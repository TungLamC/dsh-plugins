/** The account sign-ins a usage read queries with (kit/sign-ins.ts), failing as usage issues. */
import { createSignIns } from "../kit/sign-ins.js";
import { QuotaFailure } from "./tracker.js";
export { identityOf } from "../kit/sign-ins.js";
export function createAccounts(deps) {
    return createSignIns({ ...deps, fail: code => new QuotaFailure({ code }) });
}
