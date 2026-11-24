/* eslint-env mocha */
'use strict'

const assert = require('assert')
const Sequelize = require('sequelize')
const mock = require('mock-require')
const describePG = process.env.HACKMD_TEST_SESSION_POSTGRES_URL ? describe : describe.skip

describePG('Production Auth writer entrypoints with PostgreSQL', function () {
  this.timeout(15000)
  let db, User, runtime, auth, oauthLogin
  const modules = ['../lib/writeFenceProduction', '../lib/auth/userWriter', '../lib/auth/utils']
  const previous = process.env.CMD_DURABLE_WRITE_FENCE
  const previousUID = process.env.HACKMD_POD_UID
  let production
  before(async () => {
    const url = new URL(process.env.HACKMD_TEST_SESSION_POSTGRES_URL)
    assert(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.pathname === '/hackmd_session_test')
    db = new Sequelize(url.href, { logging: false })
    User = require('../lib/models/user')(db, Sequelize.DataTypes)
    await User.sync({ force: true })
    await db.query('CREATE TABLE IF NOT EXISTS hackmd_write_fence (id smallint PRIMARY KEY, revision bigint NOT NULL, epoch bigint NOT NULL, phase text NOT NULL, generation text)')
    await db.query("INSERT INTO hackmd_write_fence VALUES (1, 1, 31, 'open', NULL) ON CONFLICT (id) DO UPDATE SET revision=1, epoch=31, phase='open', generation=NULL")
    await require('../lib/migrations/20261124130000-write-fence-membership-postgres').up({ sequelize: db })
    await require('../lib/migrations/20261124140000-write-fence-release-journal').up({ sequelize: db })
    process.env.HACKMD_POD_UID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    process.env.CMD_DURABLE_WRITE_FENCE = 'true'
    mock('../lib/models', { User, sequelize: db })
    modules.forEach(name => { delete require.cache[require.resolve(name)] })
    production = require('../lib/writeFenceProduction')
    runtime = production.getRuntime(db)
    auth = require('../lib/auth/userWriter')
    oauthLogin = require('../lib/auth/utils').passportGeneralCallback
  })
  after(async () => {
    mock.stop('../lib/models')
    modules.forEach(name => { delete require.cache[require.resolve(name)] })
    if (previous === undefined) delete process.env.CMD_DURABLE_WRITE_FENCE
    else process.env.CMD_DURABLE_WRITE_FENCE = previous
    if (previousUID === undefined) delete process.env.HACKMD_POD_UID
    else process.env.HACKMD_POD_UID = previousUID
    if (db) await db.close()
  })
  it('refuses unverified startup writes and accepts verified registration', async () => {
    await assert.rejects(auth.registerEmail('production@example.test', 'secret'), /not verified/)
    await production.start(db)
    const [user, created] = await auth.registerEmail('production@example.test', 'secret')
    assert(created)
    assert(await user.verifyPassword('secret'))
  })
  it('persists OAuth callback before success and preserves omitted tokens', async () => {
    const user = await new Promise((resolve, reject) => oauthLogin('access', 'refresh', { id: 'prod-provider' }, (err, user) => err ? reject(err) : resolve(user)))
    await auth.updateProfile('prod-provider', '{"name":"updated"}')
    const stored = await User.findByPk(user.id)
    assert.strictEqual(stored.accessToken, 'access')
    assert.strictEqual(stored.refreshToken, 'refresh')
    assert.strictEqual(stored.profile, '{"name":"updated"}')
  })
  it('rejects stale epoch without falling back to legacy writes', async () => {
    await db.query("UPDATE hackmd_write_fence SET phase='draining', generation='g1' WHERE id=1")
    await assert.rejects(auth.registerEmail('blocked@example.test', 'secret'), /fence closed/)
    assert.strictEqual(await User.count({ where: { email: 'blocked@example.test' } }), 0)
    await assert.rejects(runtime.verify(), /not open/)
  })
  it('retires the production boot on clean shutdown and never falls back', async () => {
    await db.query("UPDATE hackmd_write_fence SET phase='open', generation=NULL WHERE id=1")
    assert(await production.stop())
    process.env.CMD_DURABLE_WRITE_FENCE = 'false'
    assert.strictEqual(production.getRuntime(db), runtime)
    await assert.rejects(auth.registerEmail('stopped@example.test', 'secret'), /not verified/)
    await assert.rejects(production.start(db), /stopping/)
  })
})
