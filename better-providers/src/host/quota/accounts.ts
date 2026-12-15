/** The account sign-ins a usage read queries with (kit/sign-ins.ts), failing as usage issues. */

import { createSignIns, type SignInDependencies } from '../kit/sign-ins.ts'
import { QuotaFailure, type Accounts } from './tracker.ts'

export { identityOf } from '../kit/sign-ins.ts'

export function createAccounts(deps: Omit<SignInDependencies, 'fail'>): Accounts {
  return createSignIns({ ...deps, fail: code => new QuotaFailure({ code }) })
}
