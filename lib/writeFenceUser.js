'use strict'

const Sequelize = require('sequelize')

// Opt-in durable PostgreSQL User mutations. Do not wire into authentication
// until all providers and the Pod startup fence have been reviewed.
function createFencedUserWriter (User, writer) {
  if (!User || typeof User.findOrCreate !== 'function' ||
      typeof User.findOne !== 'function' ||
      !writer || typeof writer.run !== 'function') {
    throw new TypeError('User model and durable writer runtime required')
  }

  return {
    registerEmail (email, password) {
      // Match the case-insensitive login lookup. The database unique index
      // remains essential to prevent concurrent registration races.
      return writer.run(transaction => User.findOrCreate({
        where: {
          email: Sequelize.where(
            Sequelize.fn('LOWER', Sequelize.col('email')),
            email.toLowerCase()
          )
        },
        defaults: { email, password },
        transaction
      }))
    },

    updateOAuthProfile (profileId, profile, accessToken, refreshToken) {
      // LDAP/SAML/OpenID provide profile only. Omitted tokens must not clear
      // credentials previously stored by another authentication flow.
      const defaults = { profile }
      if (accessToken !== undefined) defaults.accessToken = accessToken
      if (refreshToken !== undefined) defaults.refreshToken = refreshToken
      return writer.run(async transaction => {
        const [createdUser] = await User.findOrCreate({
          where: { profileid: profileId }, defaults, transaction
        })
        // Lock and re-read after findOrCreate to avoid overwriting concurrent
        // OAuth logins using a stale model instance.
        const user = await User.findOne({
          where: { id: createdUser.id }, transaction, lock: transaction.LOCK.UPDATE
        })
        if (!user) throw new Error('OAuth user disappeared during update')
        const changes = {}
        if (user.profile !== profile) changes.profile = profile
        if (accessToken !== undefined && user.accessToken !== accessToken) changes.accessToken = accessToken
        if (refreshToken !== undefined && user.refreshToken !== refreshToken) changes.refreshToken = refreshToken
        if (Object.keys(changes).length) await user.update(changes, { transaction })
        return user
      })
    },

    deleteUser (id, deleteToken) {
      return writer.run(async transaction => {
        const user = await User.findOne({
          where: { id }, transaction, lock: transaction.LOCK.UPDATE
        })
        if (!user || user.deleteToken !== deleteToken) return false
        await user.destroy({ transaction })
        return true
      })
    }
  }
}

exports.createFencedUserWriter = createFencedUserWriter
