let featureMap = new Map();
const polyCache = new Map();

// Largest polygon of a country, so e.g. France excludes Guiana and the US excludes Alaska
function largestPolygonFeature(id) {
  if (polyCache.has(id)) return polyCache.get(id);
  const f = featureMap.get(id);
  if (!f) return null;
  let out = f;
  if (f.geometry.type === "MultiPolygon") {
    let best = null;
    let bestArea = -1;
    for (const coords of f.geometry.coordinates) {
      const a = d3.geoArea({ type: "Polygon", coordinates: coords });
      if (a > bestArea) {
        bestArea = a;
        best = coords;
      }
    }
    out = {
      type: "Feature",
      id,
      properties: f.properties,
      geometry: { type: "Polygon", coordinates: best },
    };
  }
  polyCache.set(id, out);
  return out;
}

function geoAnchor(id) {
  const f = largestPolygonFeature(id);
  return f ? d3.geoCentroid(f) : null;
}

function screenAnchor(id) {
  const g = geoAnchor(id);
  return g ? projection(g) : null;
}

function arcD(a, b, bulge = 0.22) {
  const mx = (a[0] + b[0]) / 2;
  const my = (a[1] + b[1]) / 2;
  const dist = Math.hypot(b[0] - a[0], b[1] - a[1]);
  return `M${a[0]},${a[1]} Q${mx},${my - dist * bulge} ${b[0]},${b[1]}`;
}

function currentZoomK() {
  return svg ? d3.zoomTransform(svg.node()).k : 1;
}

// The radius is stored in data-r and divided by the zoom factor, so markers keep a constant screen size
function addDot(cls, p, r) {
  return overlay
    .append("circle")
    .attr("class", cls)
    .attr("cx", p[0])
    .attr("cy", p[1])
    .attr("data-r", r)
    .attr("r", r / currentZoomK());
}

let lastMarkerK = 0;
function updateMarkerScale(k) {
  if (!overlay || k === lastMarkerK) return;
  lastMarkerK = k;
  overlay.selectAll("circle").attr("r", function () {
    return this.getAttribute("data-r") / k;
  });
}

// Treaty arcs grow with the zoom, but slow down once zoomed in so the knot of lines stays readable.
// Screen width in px: 0.55 per zoom step up to 4x, then only 0.1 per step. The overlay is zoomed
// by k, so its CSS variable holds the width in map units (see .arc in map.css).
function arcScreenWidth(k) {
  return k <= 4 ? 0.55 * k : 2.2 + 0.1 * (k - 4);
}

let lastArcK = 0;
function updateArcWidth(k, force = false) {
  if (!overlay || (!force && k === lastArcK)) return;
  lastArcK = k;
  overlay.style("--arc-w", arcScreenWidth(k) / k);
}

function clearArcs() {
  if (overlay) overlay.selectAll("*").remove();
  if (svg) svg.select("defs").selectAll(".arc-grad").remove();
}

// Draws a line plus its glow (a second, wider, translucent stroke); drop-shadow is avoided
// because it forces a repaint on every zoom frame.
function addLine(cls, glowCls, d) {
  if (!d) return;
  if (glowCls) overlay.append("path").attr("class", glowCls).attr("d", d);
  overlay.append("path").attr("class", cls).attr("d", d);
}

// Each arc is its own path with its own gradient: slightly faded at the origin (so the knot of lines
// around the selected country stays readable) and fully bright at the partner.
// The pair is tagged with data-to, so hovering a partner can focus its arc (see setArcFocus).
const ARC_FADE = { from: 0.3, full: 0.6 }; // opacity at the origin, and the share of the arc where it is reached

function drawArcs(fromId, toIds) {
  clearArcs();
  const a = screenAnchor(fromId);
  if (!a) return;
  const defs = svg.select("defs");
  const ends = [];
  toIds.forEach((toId) => {
    if (!mapIds.has(toId)) return;
    const b = screenAnchor(toId);
    if (!b) return;
    ends.push({ id: toId, b });
    const grad = defs
      .append("linearGradient")
      .attr("class", "arc-grad")
      .attr("id", `arcg-${toId}`)
      .attr("gradientUnits", "userSpaceOnUse")
      .attr("x1", a[0])
      .attr("y1", a[1])
      .attr("x2", b[0])
      .attr("y2", b[1]);
    [
      [0, ARC_FADE.from],
      [ARC_FADE.full, 1],
      [1, 1],
    ].forEach(([o, op]) =>
      grad.append("stop").attr("offset", o).style("stop-color", "var(--c-treaty)").style("stop-opacity", op),
    );
  });
  ends.forEach(({ id, b }) =>
    overlay
      .append("path")
      .attr("class", "arc")
      .attr("data-to", id)
      .attr("d", arcD(a, b))
      .style("stroke", `url(#arcg-${id})`),
  );
  // One shared highlight (glow + solid line): it takes the shape of the hovered arc and fades in over it
  addLine("arc-hot", "arc-hot-glow", "M0,0");
  ends.forEach(({ id, b }) => {
    addDot("marker-ring", b, 6).attr("data-to", id);
    addDot("marker-dot", b, 2.6).attr("data-to", id);
  });
  addDot("marker-origin-ring", a, 12);
  addDot("marker-origin", a, 4.5);
  focusedArc = null;
  updateArcWidth(currentZoomK(), true);
}

// Hovering a treaty partner (on the map or on its chip in the card) focuses its arc:
// the shared highlight is drawn over it. Moving away removes it.
let focusedArc = null;
function setArcFocus(id) {
  if (!overlay) return;
  const arc = id ? overlay.select(`path.arc[data-to="${id}"]`) : null;
  const hit = arc && !arc.empty() ? id : null;
  if (hit === focusedArc) return;
  focusedArc = hit;
  if (hit) overlay.selectAll(".arc-hot, .arc-hot-glow").attr("d", arc.attr("d"));
  overlay.classed("has-focus", !!hit);
}

// Draws the dotted route through the visited countries.
// fatalId: country where the player was caught, joined by an amber arc from the last safe country.
function drawTrail(ids, fatalId = null) {
  clearArcs();
  const pts = ids.map(screenAnchor);
  const segs = [];
  for (let i = 0; i < pts.length - 1; i++) {
    if (pts[i] && pts[i + 1]) segs.push(arcD(pts[i], pts[i + 1], 0.2));
  }
  addLine("trail", "trail-glow", segs.join(" "));

  const last = pts[pts.length - 1];
  const fatal = fatalId ? screenAnchor(fatalId) : null;
  if (fatal && last) addLine("trail-fatal", "arc-glow", arcD(last, fatal, 0.2));

  pts.forEach((p, i) => {
    if (!p) return;
    const isLast = i === pts.length - 1;
    if (i === 0 && pts.length > 1) addDot("marker-start", p, 5.5);
    else if (isLast && !fatal) {
      addDot("marker-origin-ring", p, 12);
      addDot("marker-origin", p, 4.5);
    } else addDot("marker-trail", p, 2.6);
  });
  if (fatal) {
    addDot("marker-origin-ring", fatal, 12);
    addDot("marker-fatal", fatal, 4.5);
  }
}
