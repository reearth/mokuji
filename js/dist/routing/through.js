// A route through several points: the route from each to the next, searched
// at once over the same reader, so that the legs share the cells they read,
// and joined end to end.
/**
 * The route through `points`, in order, each leg searched as `route` is, all
 * at once. A leg starts afresh at its point: the rules' state, and the link
 * a route arrived by, are not carried over it, so that a route may turn back
 * at a point on the way. The legs share the reader, so `maxCells` counts the
 * cells every leg has read: give it for the whole route.
 */
export async function routeThrough(router, points, options = {}) {
    if (points.length < 2)
        throw new RangeError("a route is through two points or more");
    const legs = await Promise.all(points.slice(1).map((to, i) => router.route(points[i], to, options)));
    // The legs share the reader: its counts once the last was done are the most any says.
    const tally = { cellsRead: Math.max(...legs.map((l) => l.cellsRead)), rounds: Math.max(...legs.map((l) => l.rounds)) };
    const failed = legs.findIndex((l) => !l.found);
    if (failed >= 0)
        return { found: false, reason: legs[failed].reason, leg: failed, legs, ...tally };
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
    return { found: true, legs, cost, keys, line, edges, starts, ...tally };
}
