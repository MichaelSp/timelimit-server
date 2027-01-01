import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { Sequelize } from 'sequelize'
import { createUmzug } from './umzug'

const migrations = [
  '20190624-add-config-table.js',
  '20240408-add-rule-expires.js',
  '20260329-add-pings.js',
  '20260712-add-family-full-version-debts.js',
  '20260922-create-desktop-sync-receipts.js',
  '20260927-create-desktop-assignments.js'
]

test('runs migrations in sequence and reverses them through Umzug', async () => {
  const sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
  try {
    await sequelize.query('CREATE TABLE "TimelimitRules" ("id" INTEGER PRIMARY KEY)')
    await sequelize.query('CREATE TABLE "Families" ("id" INTEGER PRIMARY KEY)')
    await sequelize.query('CREATE TABLE "Devices" ("familyId" VARCHAR(10), "deviceId" VARCHAR(6), PRIMARY KEY ("familyId", "deviceId"))')
    await sequelize.query('CREATE TABLE "Categories" ("familyId" VARCHAR(10), "categoryId" VARCHAR(6), PRIMARY KEY ("familyId", "categoryId"))')

    const umzug = createUmzug(sequelize)
    await umzug.up({ migrations })
    const queryInterface = sequelize.getQueryInterface()
    assert.ok((await queryInterface.describeTable('TimelimitRules')).expiresAt)
    assert.ok((await queryInterface.describeTable('Families')).fullVersionDebts)
    for (const table of ['Configs', 'Pings', 'DesktopSyncReceipts', 'DesktopAssignments']) {
      assert.ok((await queryInterface.showAllTables()).includes(table))
    }
    assert.deepEqual((await umzug.executed()).map(({ name }) => name), migrations)

    for (const migration of [...migrations].reverse()) {
      await umzug.down({ migrations: [migration] })
    }
    assert.equal((await queryInterface.describeTable('TimelimitRules')).expiresAt, undefined)
    assert.equal((await queryInterface.describeTable('Families')).fullVersionDebts, undefined)
    for (const table of ['Configs', 'Pings', 'DesktopSyncReceipts', 'DesktopAssignments']) {
      assert.ok(!(await queryInterface.showAllTables()).includes(table))
    }
    assert.deepEqual(await umzug.executed(), [])
  } finally {
    await sequelize.close()
  }
})

test('does not record a failed legacy migration and permits retry', async () => {
  const sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
  try {
    const migration = '20230612-add-platform-level.js'
    const umzug = createUmzug(sequelize)
    await assert.rejects(umzug.up({ migrations: [migration] }))
    assert.deepEqual(await umzug.executed(), [])
    await sequelize.query('CREATE TABLE "Devices" ("id" INTEGER PRIMARY KEY)')
    await umzug.up({ migrations: [migration] })
    assert.deepEqual((await umzug.executed()).map(({ name }) => name), [migration])
    await umzug.down({ migrations: [migration] })
    assert.deepEqual(await umzug.executed(), [])
  } finally {
    await sequelize.close()
  }
})
