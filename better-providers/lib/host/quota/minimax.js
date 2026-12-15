/**
 * Usage of a MiniMax subscription key (M Plan, before that Token Plan and Coding
 * Plan) on the `minimax-cn` and `minimax` routes, from `/v1/token_plan/remains` on
 * the host the route's requests go to. Each entry of the reply is a group of
 * models with a 5-hour and a weekly window, given as the share remaining; the
 * counts beside them read 0. A refused key comes back as HTTP 200 with the code in
 * `base_resp`.
 *
 * Only a subscription key is read: a pay-as-you-go key draws on the account
 * balance, which no endpoint reports to a key.
 */
import { number, optionalRecord, record, requestJson, text } from "./http.js";
import { QuotaFailure } from "./tracker.js";
/** How MiniMax's subscription keys begin; its pay-as-you-go keys begin `sk-api-`. */
const SUBSCRIPTION_KEY_PREFIX = 'sk-cp-';
export function isSubscriptionKey(key) {
    return key.startsWith(SUBSCRIPTION_KEY_PREFIX);
}
/**
 * The usage endpoint beside a route's base URL: the API path the route's requests
 * use (`/anthropic`, `/v1`) gives way to `/v1/token_plan/remains`, and any prefix
 * before it, such as a relay's, stays.
 * @returns undefined for a base URL that is not an HTTP one.
 */
export function remainsUrl(baseUrl) {
    let url;
    try {
        url = new URL(baseUrl);
    }
    catch {
        return undefined;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:')
        return undefined;
    const prefix = url.pathname.replace(/\/+$/, '').replace(/(?:\/(?:anthropic|v1))+$/, '');
    url.pathname = `${prefix}/v1/token_plan/remains`;
    url.search = '';
    url.hash = '';
    return url.href;
}
/** A `base_resp.status_code` other than 0, as the issue it stands for. */
function failureOf(code) {
    switch (code) {
        // Authentication failed; an invalid key.
        case 1004:
        case 2049:
            return new QuotaFailure({ code: 'key-rejected' }, true);
        case 1002:
            return new QuotaFailure({ code: 'rate-limited' }, true);
        default:
            return new QuotaFailure({ code: 'request-failed' });
    }
}
export function minimaxQuota(http) {
    function window(span, remaining, end, left) {
        const share = number(remaining);
        const until = number(left);
        const resetsAt = number(end) ?? (until === undefined ? undefined : http.now() + until);
        if (share === undefined && resetsAt === undefined)
            return undefined;
        return {
            id: span,
            span,
            ...share === undefined ? {} : { usedPercent: Math.min(100, Math.max(0, 100 - share)) },
            ...resetsAt === undefined || resetsAt <= 0 ? {} : { resetsAt },
        };
    }
    function pool(value, index) {
        const raw = record(value);
        const windows = [
            window('five-hour', raw['current_interval_remaining_percent'], raw['end_time'], raw['remains_time']),
            window('weekly', raw['current_weekly_remaining_percent'], raw['weekly_end_time'], raw['weekly_remains_time']),
        ];
        return { id: text(raw['model_name']) ?? `group-${index + 1}`, windows: windows.filter(entry => entry !== undefined) };
    }
    return {
        async read(auth, signal) {
            const url = auth.baseUrl === undefined ? undefined : remainsUrl(auth.baseUrl);
            if (url === undefined)
                throw new QuotaFailure({ code: 'request-failed' });
            let raw;
            try {
                raw = record(await requestJson(http, url, { authorization: `Bearer ${auth.token}` }, signal));
            }
            catch (error) {
                // A key does not expire the way a sign-in does: a 401 refuses the key.
                if (error instanceof QuotaFailure && error.issue.code === 'auth-expired')
                    throw new QuotaFailure({ code: 'key-rejected' }, true);
                throw error;
            }
            const status = number(optionalRecord(raw['base_resp'])?.['status_code']);
            if (status !== undefined && status !== 0)
                throw failureOf(status);
            const groups = raw['model_remains'];
            if (!Array.isArray(groups))
                throw new QuotaFailure({ code: 'invalid-response' });
            const pools = [];
            // The first group of a name wins; a repeat must not replace it.
            groups.forEach((value, index) => {
                const found = pool(value, index);
                if (!pools.some(existing => existing.id === found.id))
                    pools.push(found);
            });
            return { pools, balances: [] };
        },
    };
}
