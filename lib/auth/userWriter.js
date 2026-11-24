'use strict'

const Sequelize = require('sequelize')
const models = require('../models')
const { getRuntime } = require('../writeFenceProduction')
const { createFencedUserWriter } = require('../writeFenceUser')

exports.registerEmail = function (email, password) {
  const runtime = getRuntime(models.sequelize)
  if (runtime) return createFencedUserWriter(models.User, runtime).registerEmail(email, password)
  return models.User.findOrCreate({
    where: { email: Sequelize.where(Sequelize.fn('LOWER', Sequelize.col('email')), email.toLowerCase()) },
    defaults: { email, password }
  })
}

exports.updateProfile = async function (id, profile, accessToken, refreshToken) {
  const runtime = getRuntime(models.sequelize)
  if (runtime) return createFencedUserWriter(models.User, runtime).updateOAuthProfile(id, profile, accessToken, refreshToken)
  const defaults = { profile }
  if (accessToken !== undefined) defaults.accessToken = accessToken
  if (refreshToken !== undefined) defaults.refreshToken = refreshToken
  const [user] = await models.User.findOrCreate({ where: { profileid: id }, defaults })
  await user.update(defaults)
  return user
}
