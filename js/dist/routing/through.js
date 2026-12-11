// A route through several points: the route from each to the next, searched
// at once over the same reader, so that the legs share the cells they read,
// and joined end to end.
/** The reason a search gives where the network does not join its ends
 * within what it was let use. */
const NOT_CONNECTED = "not connected";
/** The most times LegOptions has a leg searched. */
export const MAX_ATTEMPTS = 8;
async function searchLeg(router, from, to, index, options) {
    if (typeof options !== "function")
        return { route: await router.route(from, to, options), attempts: 1 };
    let route = null;
    for (let attempt = 0;; attempt++) {
        const given = await options({ from, to, index, attempt });
        if (given === null) {
            if (route)
                return { route, attempts: attempt };
            throw new RangeError(`no options for leg ${index}'s first search`);
        }
        route = await router.route(from, to, given);
        if (route.found || route.reason !== NOT_CONNECTED || attempt + 1 >= MAX_ATTEMPTS)
            return { route, attempts: attempt + 1 };
    }
}
/**
 * The route through `points`, in order, each leg searched as `route` is, all
 * at once. A leg starts afresh at its point: the rules' state, and the link
 * a route arrived by, are not carried over it, so that a route may turn back
 * at a point on the way. The legs share the reader, so `maxCells` counts the
 * cells every leg has read: give it for the whole route. `options` may be
 * LegOptions, made for each leg and each attempt at it; two points are one
 * leg, for a route searched again with more while it is not connected.
 */
export async function routeThrough(router, points, options = {}) {
    if (points.length < 2)
        throw new RangeError("a route is through two points or more");
    const searched = await Promise.all(points.slice(1).map((to, i) => searchLeg(router, points[i], to, i, options)));
    const legs = searched.map((s) => s.route);
    const attempts = searched.map((s) => s.attempts);
    // The legs share the reader: its counts once the last was done are the most any says.
    const tally = { cellsRead: Math.max(...legs.map((l) => l.cellsRead)), rounds: Math.max(...legs.map((l) => l.rounds)) };
    const failed = legs.findIndex((l) => !l.found);
    if (failed >= 0)
        return { found: false, reason: legs[failed].reason, leg: failed, legs, attempts, ...tally };
    const keys = [];
    const line = [];
    const edges = [];
    const starts = [];
    let cost = 0;
    for (const leg of legs) {
        cost += leg.cost;
        // One vertex where a leg reaches it by one key and the next leaves it by
        // another, at another level: the same point.
        const end = line[line.length - 1];
        const joined = end !== undefined && end[0] === leg.line[0][0] && end[1] === leg.line[0][1];
        starts.push({ edge: edges.length, point: joined ? line.length - 1 : line.length });
        // A key once; a vertex's two keys both, as where a route changes level.
        keys.push(...(keys[keys.length - 1] === leg.keys[0] ? leg.keys.slice(1) : leg.keys));
        line.push(...(joined ? leg.line.slice(1) : leg.line));
        edges.push(...leg.edges);
    }
    return { found: true, legs, attempts, cost, keys, line, edges, starts, ...tally };
}
