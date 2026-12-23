'use strict'
// external modules
var Sequelize = require('sequelize')
const { cloneDeep } = require('lodash')

// core
var config = require('../config')
var logger = require('../logger')

var dbconfig = cloneDeep(config.db)
// A durable-fence drain must be able to reach strict zero-session admission.
// Keep the application pool from retaining an idle backend while the fence is frozen.
if (process.env.CMD_DURABLE_WRITE_FENCE === 'true') dbconfig.pool = { ...(dbconfig.pool || {}), min: 0, idle: 1000 }
dbconfig.logging = config.debug ? (data) => {
  logger.info(data)
} : false

var sequelize = null

// Heroku specific
if (config.dbURL) {
  sequelize = new Sequelize(config.dbURL, dbconfig)
} else {
  sequelize = new Sequelize(dbconfig.database, dbconfig.username, dbconfig.password, dbconfig)
}

module.exports = require('../initModels')(sequelize)
