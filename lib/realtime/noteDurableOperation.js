'use strict'

// Persistence must complete before the prepared OT state becomes visible.
function createDurableOperation ({ queue, server, append, publish, lookupReceipt, onReceipt, onFailure }) {
  return function accept (request) {
    return queue.submit(async () => {
      if (lookupReceipt) {
        const receipt = await lookupReceipt(request)
        if (receipt) {
          await onReceipt(request, receipt)
          return receipt.revision
        }
      }
      const prepared = server.prepareOperation(request.baseRevision, request.operation)
      if (!prepared) return null
      const revision = prepared.head + 1
      await append(request, prepared, revision)
      server.commitPreparedOperation(prepared)
      await publish(request, prepared, revision)
      return revision
    }).catch(err => {
      if (queue.failed && onFailure) onFailure(err)
      throw err
    })
  }
}

exports.createDurableOperation = createDurableOperation
