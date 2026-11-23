'use strict'

const { WriteDrainGate } = require('./writeDrainGate')

// Shared within this Node.js process only. No remote control API is exposed.
exports.writeDrainGate = new WriteDrainGate()
