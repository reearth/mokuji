// The graph-cells profile (PROFILES.md): its parameters, and the distance its
// `cost-per-km` is a bound over.
/** The profile's identifier in the registry. */
export const PROFILE = "graph-cells";
/** A file this engine cannot search, or a payload not in the profile's form. */
export class RoutingError extends Error {
    constructor(message) {
        super(message);
        this.name = "RoutingError";
    }
}
const uint = (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const uints = (value) => Array.isArray(value) && value.every(uint);
/** The parameters of a file that follows graph-cells, or a RoutingError
 * saying why it cannot be searched: another profile, or parameters missing or
 * out of range. Parameters the profile does not name are ignored. */
export function paramsOf(index) {
    if (index.profile?.id !== PROFILE) {
        throw new RoutingError(`the file follows ${index.profile ? `the profile ${index.profile.id}` : "no profile"}, not ${PROFILE}`);
    }
    const p = index.profile.params;
    const refuse = (what) => {
        throw new RoutingError(`the file's ${PROFILE} parameters are not usable: ${what}`);
    };
    const precisions = p["precisions"];
    if (!uints(precisions) || precisions.length < 1 || precisions.length > 10 || precisions.some((x) => x < 1 || x > 12)) {
        refuse("precisions");
    }
    const levelStarts = p["level-starts"];
    if (!uints(levelStarts) ||
        levelStarts.length !== precisions.length ||
        levelStarts[0] !== 0 ||
        levelStarts.some((x, i) => i > 0 && x < levelStarts[i - 1])) {
        refuse("level-starts");
    }
    const coarse = p["coarse-precisions"] ?? precisions;
    if (!uints(coarse) || coarse.length !== precisions.length || coarse.some((x, i) => x < 1 || x > precisions[i])) {
        refuse("coarse-precisions");
    }
    const localBits = p["local-bits"];
    if (!uint(localBits) || localBits < 1 || localBits > 32)
        refuse("local-bits");
    const vertexWidth = p["vertex-width"];
    if (!uint(vertexWidth) || vertexWidth < 2)
        refuse("vertex-width");
    const edgeWidth = p["edge-width"];
    if (!uint(edgeWidth) || edgeWidth < 3)
        refuse("edge-width");
    const cost = p["cost"];
    if (cost !== "ds" && cost !== "dm")
        refuse("cost");
    // One that is not a uint is as if not given (PROFILES.md).
    const costPerKm = p["cost-per-km"];
    const edgeLink = p["edge-link"];
    if (edgeLink !== undefined && (!uint(edgeLink) || edgeLink < 3 || edgeLink >= edgeWidth))
        refuse("edge-link");
    const turnBack = turnBackOf(p["turn-back"], 2, vertexWidth, refuse);
    return {
        precisions: precisions,
        coarsePrecisions: coarse,
        levelStarts: levelStarts,
        localBits: localBits,
        vertexWidth: vertexWidth,
        edgeWidth: edgeWidth,
        cost: cost,
        costPerKm: uint(costPerKm) ? costPerKm : null,
        edgeLink: edgeLink === undefined ? null : edgeLink,
        turnBack,
    };
}
/** A `turn-back` parameter, as both profiles have it: none, or a place from
 * `least` and below `width`, and a mask that is not 0. */
function turnBackOf(value, least, width, refuse) {
    if (value === undefined)
        return null;
    // The mask is of 31 bits, as the number it is tested against (PROFILES.md).
    if (!uints(value) || value.length !== 2 || value[0] < least || value[0] >= width || value[1] < 1 || value[1] >= 2 ** 31)
        refuse("turn-back");
    const [place, mask] = value;
    return { place: place, mask: mask };
}
const RADIUS = 6_371_000;
const RAD = Math.PI / 180;
/** Metres between two points along a sphere of radius 6,371 km, the distance
 * `cost-per-km` bounds edges over (PROFILES.md). */
export function metres([lon1, lat1], [lon2, lat2]) {
    return metresBetween(lon1, lat1, lon2, lat2);
}
/** metres(), from the four numbers: for a search, without an array a point. */
export function metresBetween(lon1, lat1, lon2, lat2) {
    const a = Math.sin(((lat2 - lat1) * RAD) / 2) ** 2 + Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(((lon2 - lon1) * RAD) / 2) ** 2;
    return 2 * RADIUS * Math.asin(Math.sqrt(Math.min(1, a)));
}
/** Whether two points are within `r` metres by metres(): the distance along
 * the sphere is never less than the difference in latitude, so points
 * further apart than that by latitude alone are not, without the
 * trigonometry (a search asks for each vertex it expands). */
export function within(p, q, r) {
    if (Math.abs(q[1] - p[1]) * RAD * RADIUS > r * (1 + 1e-9) + 1e-6)
        return false;
    return metres(p, q) <= r;
}
/** The hierarchy profile's identifier in the registry. */
export const HIERARCHY_PROFILE = "graph-ch";
/** The parameters of a file that follows graph-ch, or a RoutingError saying
 * why it cannot be searched. Parameters the profile does not name are
 * ignored. */
export function hierarchyParamsOf(index) {
    if (index.profile?.id !== HIERARCHY_PROFILE) {
        throw new RoutingError(`the file follows ${index.profile ? `the profile ${index.profile.id}` : "no profile"}, not ${HIERARCHY_PROFILE}`);
    }
    const p = index.profile.params;
    const refuse = (what) => {
        throw new RoutingError(`the file's ${HIERARCHY_PROFILE} parameters are not usable: ${what}`);
    };
    const at = (name, least, most = Number.MAX_SAFE_INTEGER) => {
        const value = p[name];
        if (!uint(value) || value < least || value > most)
            refuse(name);
        return value;
    };
    // 1 or 0 (a CBOR true or false read as the same, which mokuji's own
    // writer writes as 1 and 0).
    const flag = (name) => {
        const value = p[name];
        if (value === undefined || value === 0 || value === false)
            return false;
        if (value === 1 || value === true)
            return true;
        return refuse(name);
    };
    const ends = flag("ends");
    const places = flag("places");
    const vertexWidth = at("vertex-width", 3);
    const edgeWidth = at("edge-width", ends ? 10 : 6);
    const originalWidth = at("original-width", places ? 8 : 7);
    return {
        levels: at("levels", 1, 10),
        precision: at("precision", 1, 12),
        unpackStart: at("unpack-start", 1),
        vertexWidth,
        edgeWidth,
        originalWidth,
        costs: p.costs === undefined || p.costs === "network" ? "network" : p.costs === "weighed" ? "weighed" : refuse("costs"),
        ends,
        turnBack: turnBackOf(p["turn-back"], 3, vertexWidth, refuse),
        places,
    };
}
