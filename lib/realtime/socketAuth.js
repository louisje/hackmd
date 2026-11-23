'use strict'

// The preceding secure middleware validates the signed session cookie.
function authorizeSocket (store, passport, gate) {
  return function (socket, next) {
    const req = socket.request
    req.user = { logged_in: false }
    const authenticate = (resolve, reject) => {
      let completed = false
      const done = err => {
        if (completed) return
        completed = true
        try {
          // Prevent connection-side writes after the drain fence closes.
          const drainError = gate && gate.status().phase !== 'resumed'
            ? new Error('socket authentication rejected: drain active')
            : null
          next(drainError || err)
          resolve()
        } catch (error) {
          reject(error)
        }
      }
      try {
        store.get(req.sessionID, (err, session) => {
          if (err || !session || !session.passport || session.passport.user === undefined) return done()
          try {
            passport.deserializeUser(session.passport.user, req, (err, user) => {
              if (!err && user) {
                req.user = user
                req.user.logged_in = true
              }
              done()
            })
          } catch (error) {
            done(error)
          }
        })
      } catch (error) {
        done(error)
      }
    }
    if (!gate) return authenticate(() => {}, () => {})
    const admitted = gate.admitDetached(() => new Promise(authenticate))
    if (!admitted) next(new Error('socket authentication rejected: drain active'))
  }
}

module.exports = { authorizeSocket }
