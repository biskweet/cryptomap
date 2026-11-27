const cytoscape = require("cytoscape");
const euler = require('cytoscape-euler');

const fs = require("fs");

global.requestAnimationFrame = require('raf');

cytoscape.use(euler);

const OUTFILE = "public/data.json"


const exportGraph = (cy) => {
    const elements = [
        ...cy.nodes().map(n => ({
            group: 'nodes',
            data: n.data(),
            position: n.position()
        })),
        ...cy.edges().map(e => ({
            group: 'edges',
            data: e.data()
        }))
    ];
    return JSON.stringify(elements);
};


const reorderData = (data) => {
    const nodes = data.nodes;
    const edges = data.edges;

    nodes.sort((n1, n2) =>
        edges.filter(edge => edge.data.target == n1.data.id).length * 1e6 + parseInt(n1.data.year || "1970")
            - edges.filter(edge => edge.data.target == n2.data.id).length * 1e6 + parseInt(n2.data.year || "1970")
    );

    const nodeIds = nodes.map(node => node.data.id);

    edges.sort((e1, e2) =>
        nodeIds.indexOf(e1.data.source) * 1e6 + nodeIds.indexOf(e1.data.target)
            - nodeIds.indexOf(e2.data.source) * 1e6 + nodeIds.indexOf(e2.data.target)
    );

    return nodes.concat(edges);
}


const fileData = fs.readFileSync("data-clean.json", { encoding: 'utf-8' });
const data = reorderData(JSON.parse(fileData));

const style_data = [
    {
        selector: 'node',
        style: {
            'shape': 'round-rectangle',
            'width': 'label',
            'height': 'label',
            'padding': '10px',

            'background-color': '#fff',
            'border-width': 2,
            'border-color': '#0074D9',
            'border-opacity': 0.8,

            'label': function(node) {
                return node.data('label') + '\n' + node.data('year');
            },

            'text-valign': 'center',
            'text-halign': 'center',
            'color': '#333',
            'font-family': 'Helvetica, Arial, sans-serif',
            'font-size': '12px',

            'text-wrap': 'wrap',
            'text-max-width': '100px',

            'ghost': 'no',
            'text-events': 'no',
        }
    },
    {
        selector: '.highlighted',
        style: {
            'background-color': '#FF851B',
            'transition-property': 'background-color, line-color',
            'transition-duration': '0.3s'
        },
    },
    {
        selector: 'edge',
        style: {
            'width': 2,
            'line-color': '#999',
            'target-arrow-color': '#999',
            'target-arrow-shape': 'triangle',
            'curve-style': 'straight',
            'control-point-step-size': 40
        }
    }
]

// ---------------------------------------------------------------------------
// Layout pipeline (per connected component):
//   1. stress-majorization by SGD -> untangled initial placement
//   2. euler force simulation     -> organic refinement
//   3. overlap removal            -> euler treats nodes as points, they are label-sized boxes
//   4. crossing minimisation      -> local search moving nodes and rotating hanging branches
//   5. component packing          -> components were laid out independently and overlap
// ---------------------------------------------------------------------------

// Ideal edge length: longer around hubs so that their many students have room.
const BASE_EDGE_LENGTH = 90;
const DEGREE_EDGE_LENGTH = 20;
const sqrtDeg = n => Math.sqrt(n.degree());
const edgeLength = e => BASE_EDGE_LENGTH + DEGREE_EDGE_LENGTH * (sqrtDeg(e.source()) + sqrtDeg(e.target()));

const layout_euler = {
    name: "euler",
    springLength: edgeLength,
    springCoeff: edge => 0.0002,
    mass: node => 3 + node.degree(),
    gravity: -10.0,
    pull: 0.0,
    theta: 0.5,
    dragCoeff: 0.005,
    movementThreshold: 1,
    timeStep: 15,
    // Must be false in Node: with animate:true, run() only performs the first
    // frame (10 ticks) and schedules the rest via requestAnimationFrame, so the
    // graph would be exported long before the simulation converges.
    animate: false,
    maxIterations: 100000,
    maxSimulationTime: 1000000,
    fit: false,
    padding: 50
}

// Estimated rendered box of a node (font 12px, text-max-width 100px, padding 10px).
// Headless cytoscape has no renderer, so it cannot measure labels itself.
const nodeBox = n => {
    const charWidth = 6.6, label = n.data("label") || "";
    let lines = 1, cur = 0, w = 0;
    for (const word of label.split(/\s+/)) {
        const l = word.length * charWidth;
        if (cur && cur + charWidth + l > 100) { lines++; w = Math.max(w, cur); cur = l; }
        else cur += (cur ? charWidth : 0) + l;
    }
    w = Math.max(w, cur, 4 * charWidth);
    return { w: Math.min(w, 100) + 24, h: (lines + 1) * 15 + 24 }; // +1 line for the year
};

// Stress majorization by SGD (Zheng, Pawar & Goodman, 2018): places nodes so that
// Euclidean distances match shortest-path distances. Deterministic (seeded).
const sgdLayout = (comp, iterations = 30) => {
    const ns = comp.nodes().toArray(), n = ns.length;
    if (n < 2) return;
    const idx = new Map(ns.map((v, i) => [v.id(), i]));
    const adj = ns.map(v => v.connectedEdges().map(e => {
        const u = e.source().id() === v.id() ? e.target() : e.source();
        return [idx.get(u.id()), edgeLength(e)];
    }));

    const pairs = []; // flat [i, j, d_ij, ...]
    for (let s = 0; s < n; s++) {
        const d = new Float64Array(n).fill(Infinity), done = new Uint8Array(n), heap = [[0, s]];
        d[s] = 0;
        while (heap.length) { // Dijkstra; components are small and sparse
            const [dv, v] = heap.pop();
            if (done[v]) continue;
            done[v] = 1;
            for (const [u, l] of adj[v]) if (dv + l < d[u]) {
                d[u] = dv + l; heap.push([d[u], u]); heap.sort((a, b) => b[0] - a[0]);
            }
        }
        for (let t = s + 1; t < n; t++) pairs.push(s, t, d[t]);
    }

    let seed = 42;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const X = new Float64Array(n), Y = new Float64Array(n);
    for (let i = 0; i < n; i++) { X[i] = rand() * n * 100; Y[i] = rand() * n * 100; }

    let dmin = Infinity, dmax = 0;
    for (let k = 2; k < pairs.length; k += 3) { dmin = Math.min(dmin, pairs[k]); dmax = Math.max(dmax, pairs[k]); }
    const etaMax = dmax * dmax, etaMin = 0.01 * dmin * dmin;
    const lambda = Math.log(etaMax / etaMin) / (iterations - 1);
    const P = pairs.length / 3, order = Int32Array.from({ length: P }, (_, i) => i);

    for (let it = 0; it < iterations; it++) {
        const eta = etaMax * Math.exp(-lambda * it);
        for (let i = P - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
        for (let k = 0; k < P; k++) {
            const p = order[k] * 3, a = pairs[p], b = pairs[p + 1], d = pairs[p + 2];
            const mu = Math.min(1, eta / (d * d));
            const dx = X[a] - X[b], dy = Y[a] - Y[b], m = Math.hypot(dx, dy) || 1e-9;
            const r = mu * (m - d) / (2 * m);
            X[a] -= r * dx; Y[a] -= r * dy; X[b] += r * dx; Y[b] += r * dy;
        }
    }
    ns.forEach((v, i) => v.position({ x: X[i], y: Y[i] }));
};

// Push overlapping boxes apart along the axis of least penetration.
const removeOverlaps = (comp, margin = 8, maxRounds = 200) => {
    const ns = comp.nodes().toArray();
    if (ns.length < 2) return;
    const P = ns.map(n => ({ ...n.position() })), B = ns.map(n => n.scratch("box")), cell = 160;
    for (let round = 0; round < maxRounds; round++) {
        const grid = new Map();
        let moved = 0;
        P.forEach((p, i) => {
            const k = Math.floor(p.x / cell) + "," + Math.floor(p.y / cell);
            if (!grid.has(k)) grid.set(k, []);
            grid.get(k).push(i);
        });
        P.forEach((p, i) => {
            const gx = Math.floor(p.x / cell), gy = Math.floor(p.y / cell);
            for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (const j of grid.get((gx + dx) + "," + (gy + dy)) || []) {
                if (j <= i) continue;
                const q = P[j];
                const ox = (B[i].w + B[j].w) / 2 + margin - Math.abs(p.x - q.x);
                const oy = (B[i].h + B[j].h) / 2 + margin - Math.abs(p.y - q.y);
                if (ox <= 0 || oy <= 0) continue;
                moved++;
                if (ox < oy) { const s = (p.x < q.x ? -1 : 1) * ox / 2; p.x += s; q.x -= s; }
                else { const s = (p.y < q.y ? -1 : 1) * oy / 2; p.y += s; q.y -= s; }
            }
        });
        if (!moved) break;
    }
    ns.forEach((n, i) => n.position(P[i]));
};

// Crossing minimisation by local search. Two kinds of moves, both accepted only if they
// strictly lower
//   cost = crossings + nodeEdgeWeight * (edges passing through unrelated node boxes)
//          + lengthPenalty * sum((len/ideal - 1)^2)
// over the affected edges and nodes, and do not make node boxes overlap:
//   - node moves: try candidate positions for nodes on crossing edges, nodes that an edge
//     passes through, and the endpoints of such edges;
//   - branch moves: rotate / mirror a whole hanging subtree around its attachment node.
const minimizeCrossings = (comp, { passes = 30, lengthPenalty = 0.02, nodeEdgeWeight = 0.1, edgeClearance = 6, margin = 8, seed = 1 } = {}) => {
    const ns = comp.nodes().toArray(), n = ns.length;
    const es = comp.edges().toArray(), m = es.length;
    if (m < 2) return;
    const idx = new Map(ns.map((v, i) => [v.id(), i]));
    const X = Float64Array.from(ns, v => v.position().x), Y = Float64Array.from(ns, v => v.position().y);
    const W = Float64Array.from(ns, v => v.scratch("box").w), H = Float64Array.from(ns, v => v.scratch("box").h);
    const S = Int32Array.from(es, e => idx.get(e.source().id())), T = Int32Array.from(es, e => idx.get(e.target().id()));
    const L = Float64Array.from(es, e => edgeLength(e));
    const inc = ns.map(() => []);
    for (let k = 0; k < m; k++) { inc[S[k]].push(k); inc[T[k]].push(k); }
    let rs = seed;
    const rand = () => (rs = (rs * 1103515245 + 12345) % 2147483648) / 2147483648;

    const cross = (a, b) => { // proper intersection of edges a and b (shared endpoints never count)
        const p = S[a], q = T[a], r = S[b], s = T[b];
        if (p === r || p === s || q === r || q === s) return 0;
        const o = (i, j, k) => (Y[k] - Y[i]) * (X[j] - X[i]) - (Y[j] - Y[i]) * (X[k] - X[i]);
        return (o(r, s, p) * o(r, s, q) < 0 && o(p, q, r) * o(p, q, s) < 0) ? 1 : 0;
    };
    // does edge k pass through the box of node i (grown by edgeClearance)? Liang-Barsky clipping.
    const hitsBox = (k, i) => {
        const p = S[k], q = T[k];
        if (i === p || i === q) return 0;
        const hw = W[i] / 2 + edgeClearance, hh = H[i] / 2 + edgeClearance;
        const x1 = X[i] - hw, x2 = X[i] + hw, y1 = Y[i] - hh, y2 = Y[i] + hh;
        if (Math.max(X[p], X[q]) < x1 || Math.min(X[p], X[q]) > x2 || Math.max(Y[p], Y[q]) < y1 || Math.min(Y[p], Y[q]) > y2) return 0;
        const dx = X[q] - X[p], dy = Y[q] - Y[p];
        let t0 = 0, t1 = 1;
        for (const [pk, qk] of [[-dx, X[p] - x1], [dx, x2 - X[p]], [-dy, Y[p] - y1], [dy, y2 - Y[p]]]) {
            if (pk === 0) { if (qk < 0) return 0; }
            else { const t = qk / pk; if (pk < 0) t0 = Math.max(t0, t); else t1 = Math.min(t1, t); if (t0 > t1) return 0; }
        }
        return 1;
    };
    const lenCost = k => { const d = Math.hypot(X[S[k]] - X[T[k]], Y[S[k]] - Y[T[k]]) / L[k] - 1; return lengthPenalty * d * d; };
    // cost of everything touched by a move: crossings of the moved edges (pairs inside the set
    // counted once), node-edge hits involving a moved edge or a moved node, and length terms
    const costOf = (edgeSet, inSet, group) => {
        let c = 0;
        for (const a of edgeSet) {
            c += lenCost(a);
            for (let b = 0; b < m; b++) if (b !== a && cross(a, b)) c += inSet[b] ? (b > a ? 1 : 0) : 1;
            for (let i = 0; i < n; i++) c += nodeEdgeWeight * hitsBox(a, i);
        }
        for (const i of group) for (let k = 0; k < m; k++) if (!inSet[k]) c += nodeEdgeWeight * hitsBox(k, i);
        return c;
    };
    // Pairs inside the moved group are checked too: rotating a branch keeps centre distances
    // but node boxes are axis-aligned, so side-by-side boxes can collide once rotated.
    const overlaps = (moved, isMoved) => {
        for (const i of moved) for (let j = 0; j < n; j++) {
            if (j === i || (isMoved[j] && j < i)) continue;
            if (Math.abs(X[i] - X[j]) < (W[i] + W[j]) / 2 + margin && Math.abs(Y[i] - Y[j]) < (H[i] + H[j]) / 2 + margin) return true;
        }
        return false;
    };
    const totalCrossings = () => { let c = 0; for (let a = 0; a < m; a++) for (let b = a + 1; b < m; b++) c += cross(a, b); return c; };

    // Try new positions for a group of nodes; keep the best one if it improves the cost.
    const tryGroup = (group, candidates) => {
        const isMoved = new Uint8Array(n); group.forEach(i => isMoved[i] = 1);
        const edgeSet = [...new Set(group.flatMap(i => inc[i]))], inSet = new Uint8Array(m); edgeSet.forEach(k => inSet[k] = 1);
        const ox = group.map(i => X[i]), oy = group.map(i => Y[i]);
        let best = costOf(edgeSet, inSet, group) - 1e-9, bestPos = null;
        for (const pos of candidates) {
            group.forEach((i, g) => { X[i] = pos[g][0]; Y[i] = pos[g][1]; });
            if (!overlaps(group, isMoved)) {
                const c = costOf(edgeSet, inSet, group);
                if (c < best) { best = c; bestPos = pos; }
            }
        }
        const fin = bestPos || group.map((_, g) => [ox[g], oy[g]]);
        group.forEach((i, g) => { X[i] = fin[g][0]; Y[i] = fin[g][1]; });
        return !!bestPos;
    };

    // Hanging subtrees: for each bridge (u, v), the side containing v if it is the smaller side.
    const subtrees = [];
    {
        // bridges via Tarjan (iterative)
        const disc = new Int32Array(n).fill(-1), low = new Int32Array(n); let t = 0;
        const nbr = ns.map(() => []); for (let k = 0; k < m; k++) { nbr[S[k]].push([T[k], k]); nbr[T[k]].push([S[k], k]); }
        const isBridge = new Uint8Array(m);
        for (let r = 0; r < n; r++) if (disc[r] < 0) {
            const st = [[r, -1, 0]]; disc[r] = low[r] = t++;
            while (st.length) {
                const top = st[st.length - 1], [v, pe] = top;
                if (top[2] < nbr[v].length) {
                    const [u, k] = nbr[v][top[2]++];
                    if (k === pe) continue;
                    if (disc[u] < 0) { disc[u] = low[u] = t++; st.push([u, k, 0]); }
                    else low[v] = Math.min(low[v], disc[u]);
                } else {
                    st.pop();
                    if (st.length) { const p = st[st.length - 1][0]; low[p] = Math.min(low[p], low[v]); if (low[v] > disc[p]) isBridge[pe] = 1; }
                }
            }
        }
        for (let k = 0; k < m; k++) if (isBridge[k]) for (const [root, child] of [[S[k], T[k]], [T[k], S[k]]]) {
            const seen = new Uint8Array(n); seen[root] = 1; seen[child] = 1; const q = [child];
            for (let h = 0; h < q.length && q.length <= n / 2; h++) for (const [u] of nbr[q[h]]) if (!seen[u]) { seen[u] = 1; q.push(u); }
            if (q.length <= n / 2 && q.length <= 150) subtrees.push({ root, nodes: q });
        }
    }

    for (let pass = 0; pass < passes; pass++) {
        let improved = 0;
        // node moves, for nodes on crossing edges and nodes involved in node-edge hits
        const crossingNode = new Uint8Array(n), hitBy = ns.map(() => []);
        for (let a = 0; a < m; a++) for (let b = a + 1; b < m; b++) if (cross(a, b)) { crossingNode[S[a]] = crossingNode[T[a]] = crossingNode[S[b]] = crossingNode[T[b]] = 1; }
        for (let k = 0; k < m; k++) for (let i = 0; i < n; i++) if (hitsBox(k, i)) { hitBy[i].push(k); crossingNode[i] = crossingNode[S[k]] = crossingNode[T[k]] = 1; }
        for (let i = 0; i < n; i++) {
            if (!crossingNode[i]) continue;
            const nb = inc[i].map(k => S[k] === i ? T[k] : S[k]);
            const bx = nb.reduce((s, j) => s + X[j], 0) / nb.length, by = nb.reduce((s, j) => s + Y[j], 0) / nb.length;
            const cands = [];
            for (const j of nb) cands.push([[2 * X[j] - X[i], 2 * Y[j] - Y[i]]]); // reflect across a neighbour
            for (const k of hitBy[i]) { // step sideways off an edge that passes through this node
                const ex = X[T[k]] - X[S[k]], ey = Y[T[k]] - Y[S[k]], el = Math.hypot(ex, ey) || 1, nx = -ey / el, ny = ex / el;
                for (const r of [30, 60, 100, 160]) for (const sgn of [1, -1]) cands.push([[X[i] + sgn * r * nx, Y[i] + sgn * r * ny]]);
            }
            for (let c = 0; c < 30; c++) {
                const r = [20, 40, 120, 300, 600][c % 5] * (0.5 + rand()), th = rand() * 2 * Math.PI;
                const [cx, cy] = c % 2 ? [bx, by] : [X[i], Y[i]];
                cands.push([[cx + r * Math.cos(th), cy + r * Math.sin(th)]]);
            }
            if (tryGroup([i], cands)) improved++;
        }
        // branch moves: rotate / mirror subtrees around their root
        for (const { root, nodes } of subtrees) {
            const rx = X[root], ry = Y[root];
            const cands = [];
            for (const deg of [-150, -120, -90, -60, -40, -20, 20, 40, 60, 90, 120, 150, 180]) for (const mirror of [false, true]) {
                const th = deg * Math.PI / 180, c = Math.cos(th), s = Math.sin(th);
                // mirror across the axis root -> first child, then rotate
                const ax = X[nodes[0]] - rx, ay = Y[nodes[0]] - ry, al = Math.hypot(ax, ay) || 1, ux = ax / al, uy = ay / al;
                cands.push(nodes.map(i => {
                    let dx = X[i] - rx, dy = Y[i] - ry;
                    if (mirror) { const d = dx * ux + dy * uy; dx = 2 * d * ux - dx; dy = 2 * d * uy - dy; }
                    return [rx + c * dx - s * dy, ry + s * dx + c * dy];
                }));
            }
            if (tryGroup(nodes, cands)) improved++;
        }
        if (!improved) break;
    }
    ns.forEach((v, i) => v.position({ x: X[i], y: Y[i] }));
    let nodeEdge = 0;
    for (let k = 0; k < m; k++) for (let i = 0; i < n; i++) nodeEdge += hitsBox(k, i);
    return { crossings: totalCrossings(), nodeEdge };
};

// Largest component on top, the others shelf-packed (tallest first) below it.
const packComponents = (cy, gap = 400, aspect = 16 / 9) => {
    const comps = cy.elements().components().map(c => {
        let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
        c.nodes().forEach(n => {
            const p = n.position(), b = n.scratch("box");
            x1 = Math.min(x1, p.x - b.w / 2); x2 = Math.max(x2, p.x + b.w / 2);
            y1 = Math.min(y1, p.y - b.h / 2); y2 = Math.max(y2, p.y + b.h / 2);
        });
        return { c, x1, y1, w: x2 - x1, h: y2 - y1 };
    }).sort((a, b) => b.c.nodes().length - a.c.nodes().length);

    const [big, ...rest] = comps;
    rest.sort((a, b) => b.h - a.h);
    const area = comps.reduce((s, o) => s + (o.w + gap) * (o.h + gap), 0);
    const W = Math.max(big.w, Math.sqrt(area * aspect));
    const place = (o, x, y) => o.c.nodes().forEach(n => {
        const p = n.position();
        n.position({ x: p.x - o.x1 + x, y: p.y - o.y1 + y });
    });

    place(big, (W - big.w) / 2, 0);
    let x = 0, y = big.h + 2 * gap, rowH = 0;
    for (const o of rest) {
        if (x + o.w > W) { x = 0; y += rowH + gap; rowH = 0; }
        place(o, x, y);
        x += o.w + gap;
        rowH = Math.max(rowH, o.h);
    }
};


console.log("Building graph with", data.length, "elements...");

const cy = cytoscape({
    container: null,
    headless: true,
    elements: data,
});

cy.nodes().forEach(n => n.scratch("box", nodeBox(n)));
const components = cy.elements().components();

console.time("SGD initialisation");
components.forEach(c => sgdLayout(c));
console.timeEnd("SGD initialisation");

console.time("Euler simulation");
components.forEach(c => c.layout(layout_euler).run());
console.timeEnd("Euler simulation");

components.forEach(c => removeOverlaps(c));

console.time("Crossing minimisation");
let crossings = 0, nodeEdge = 0;
components.forEach(c => {
    const r = minimizeCrossings(c, { passes: 40 });
    if (r) { crossings += r.crossings; nodeEdge += r.nodeEdge; }
});
console.timeEnd("Crossing minimisation");
console.log("Edge crossings:", crossings, "- edges through nodes:", nodeEdge);

packComponents(cy);

console.log("Exporting...");

const result = exportGraph(cy);

console.log("Writing", result.length, "bytes");

fs.writeFileSync(OUTFILE, result);
