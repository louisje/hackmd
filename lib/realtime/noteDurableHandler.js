'use strict'

const { createHash } = require('crypto')
const { NoteOperationQueue } = require('./noteOperationQueue')
const { createDurableOperation } = require('./noteDurableOperation')
const { NoteOperationJournal } = require('./noteOperationJournal')

function attachDurableHandler ({ note, models, writer, gate, getUser, onFailure }) {
  const journal = new NoteOperationJournal(models.sequelize, note.authority.registry)
  const queue = new NoteOperationQueue(gate)
  note.server.durableGeneration = note.authority.generation
  note.journal = journal
  note.operationQueue = queue
  const lookupReceipt = async request => {
      if (typeof request.operationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(request.operationId)) throw new Error('durable operation ID required')
      const user = getUser(request.socket)
      const authorId = user && user.id ? user.id : null
      const sessionId = request.socket.request.sessionID
      if (!authorId && !sessionId) throw new Error('verified session required')
      request.receiptPrincipal = authorId ? 'user:' + authorId : 'session:' + createHash('sha256').update(sessionId).digest('hex')
      request.author = user
      return journal.lookupReceipt({ noteId: note.id, generation: note.authority.generation, epoch: writer.observedEpoch(), operationId: request.operationId, baseRevision: request.baseRevision, originalOperation: request.operation.wrapped.toJSON(), authorId, receiptPrincipal: request.receiptPrincipal })
  }
  // Receipt-only reconciliation must never fall through to operation append.
  note.server.durableLookupReceipt = request => queue.submit(async () => {
    // A read-only lookup failure cannot make the in-memory OT head ambiguous.
    try {
      const receipt = await lookupReceipt(request)
      return { receipt, generation: note.authority.generation, revision: note.server.operations.length, str: note.server.document }
    } catch (err) {
      return { rejected: true }
    }
  })
  note.server.durableAccept = createDurableOperation({
    queue,
    server: note.server,
    lookupReceipt,
    onReceipt: (request, receipt) => request.socket.emit('operation_receipt', { ...receipt, operationId: request.operationId }),
    append: async (request, prepared, revision) => {
      const user = request.author
      const authorId = user && user.id ? user.id : null
      const timestamp = Date.now()
      const operation = prepared.operation.wrapped.toJSON()
      const authorship = models.Note.updateAuthorshipByOperation(operation, authorId, JSON.parse(JSON.stringify(note.authorship || [])), timestamp)
      let author
      await journal.append({ noteId: note.id, generation: note.authority.generation, epoch: writer.observedEpoch(), operationId: request.operationId, baseRevision: request.baseRevision, appliedRevision: revision, operation, originalOperation: request.operation.wrapped.toJSON(), authorId, receiptPrincipal: request.receiptPrincipal, authorshipTimestamp: timestamp }, authorId ? async transaction => {
        ;[author] = await models.Author.findOrCreate({ where: { noteId: note.id, userId: authorId }, defaults: { noteId: note.id, userId: authorId, color: user.color }, transaction })
      } : undefined)
      request.committed = { authorId, author, user, authorship, timestamp }
    },
    publish: (request, prepared, revision) => {
      const { authorId, author, user, authorship, timestamp } = request.committed
      note.authorship = authorship
      note.lastchangeuser = authorId
      if (authorId) {
        note.authors[authorId] = { userid: authorId, color: author.color, photo: user.photo, name: user.name }
        note.tempUsers[authorId] = timestamp
      }
      note.server.publishDurableOperation(request.socket, prepared, revision)
      request.socket.emit('operation_receipt', { generation: note.authority.generation, revision, operationId: request.operationId })
    },
    onFailure: err => {
      gate.markUnresolved('journal:' + note.id)
      if (onFailure) onFailure(err)
    }
  })
  return queue
}

exports.attachDurableHandler = attachDurableHandler
