'use strict'

const fs = require('fs')
const path = require('path')
const Sequelize = require('sequelize')
const modelDirectory = path.join(__dirname, 'models')

module.exports = function initModels (sequelize) {
  // [Postgres] Handling NULL bytes
  // https://github.com/sequelize/sequelize/issues/6485
  function stripNullByte (value) {
    value = '' + value
    // eslint-disable-next-line no-control-regex
    return value ? value.replace(/\u0000/g, '') : value
  }
  sequelize.stripNullByte = stripNullByte

  function processData (data, _default, process) {
    if (data === undefined) return data
    else return data === null ? _default : (process ? process(data) : data)
  }
  sequelize.processData = processData

  var db = {}

  fs.readdirSync(modelDirectory)
    .filter(function (file) {
      return (file.indexOf('.') !== 0) && (file !== 'index.js')
    })
    .forEach(function (file) {
      var model = require(path.join(modelDirectory, file))(sequelize, Sequelize)
      db[model.name] = model
    })

  Object.keys(db).forEach(function (modelName) {
    if ('associate' in db[modelName]) {
      db[modelName].associate(db)
    }
  })

  db.sequelize = sequelize
  db.Sequelize = Sequelize
  return db
}
