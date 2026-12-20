/*
 * server component for the TimeLimit App
 * Copyright (C) 2019 - 2021 Jonas Lochmann
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as
 * published by the Free Software Foundation, version 3 of the License.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

import { Transaction } from "sequelize"
import { attributesVersion2 as authTokenAttributes } from "../../authtoken.js"
import { attributesVersion2 as mailLoginTokenAttributes } from "../../maillogintoken.js"
import { Migration } from "../../main.js"

export const up: Migration = async ({ context }) => {
  const queryInterface = context.getQueryInterface()
  await context.transaction(
    {
      type: Transaction.TYPES.EXCLUSIVE,
    },
    async (transaction: Transaction) => {
      await queryInterface.addColumn(
        "AuthTokens",
        "locale",
        {
          ...authTokenAttributes.locale,
        },
        {
          transaction,
        },
      )

      await queryInterface.addColumn(
        "MailLoginTokens",
        "locale",
        {
          ...mailLoginTokenAttributes.locale,
        },
        {
          transaction,
        },
      )
    },
  )
}

export const down: Migration = async ({ context }) => {
  const queryInterface = context.getQueryInterface()
  await context.transaction(
    {
      type: Transaction.TYPES.EXCLUSIVE,
    },
    async (transaction: Transaction) => {
      await queryInterface.removeColumn("AuthTokens", "locale", {
        transaction,
      })
      await queryInterface.removeColumn("MailLoginTokens", "locale", {
        transaction,
      })
    },
  )
}
