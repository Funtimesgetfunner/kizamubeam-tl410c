//! Canvas geometry → TopWisdom path layers (polyline, circle, hatch).
//!
//! Millimetres, y up, origin at the design bbox min (same placement as the
//! Tzoutput circle sitting at `(r, r)` in job space). Start-when-ungated uses this
//! same path builder; [`crate::topwisdom_body::build_centred_job_out`] is
//! extents-scaffold only (SMOKE/tests) — never Start.
//! Cut power/feed default to zero — do not invent fire.

use crate::topwisdom_body::{
    build_layered_job_out, hatch_path_ops, mm_to_units, per_mille_to_14bit,
    polyline_abs_a0_path_ops, polyline_is_axis_aligned, polyline_path_ops, LayerHeaderSpec,
    PathLayer, PathOp, ScaffoldCutParams,
};

/// LightBurn TopWisdom curve tolerance (mm) when subdividing circles and curves.
pub const CURVE_TOLERANCE_MM: f64 = 0.050;

/// Equal circle steps so each chord sagitta stays ≤ [`CURVE_TOLERANCE_MM`].
pub fn circle_steps_mm(r_mm: f64) -> u32 {
    circle_steps_for_radius_mm(r_mm, CURVE_TOLERANCE_MM)
}

/// Equal circle steps for radius `r_mm` and chord sagitta tolerance `tol_mm`.
pub fn circle_steps_for_radius_mm(r_mm: f64, tol_mm: f64) -> u32 {
    const MIN_STEPS: u32 = 3;
    if !(r_mm.is_finite() && r_mm > 0.0 && tol_mm.is_finite() && tol_mm > 0.0) {
        return MIN_STEPS;
    }
    if tol_mm >= r_mm {
        return MIN_STEPS;
    }
    let half = (1.0 - tol_mm / r_mm).clamp(-1.0, 1.0).acos();
    if !(half.is_finite() && half > 0.0) {
        return MIN_STEPS;
    }
    ((std::f64::consts::PI / half).ceil() as u32).max(MIN_STEPS)
}

/// AutoLaser Engrave accuracy / hatch pitch (TzOutput layer B, `base-rectnagle-engrave`).
pub const ENGRAVE_HATCH_PITCH_MM: f64 = 0.05;

/// One canvas primitive in millimetres (y up).
#[derive(Debug, Clone)]
pub enum CanvasGeom {
    /// Open or closed polyline. `flag20`/`curve`: circle-style all-`0xa1` when true;
    /// line-style `0x81`/`0xa2` (Tzoutput triangle) when false.
    Polyline {
        pts_mm: Vec<(f64, f64)>,
        flag20: bool,
    },
    /// Sampled circle, start at `(cx+r, cy)`, CCW, `steps` compact moves (`0xa1`).
    Circle {
        cx_mm: f64,
        cy_mm: f64,
        r_mm: f64,
        steps: u32,
        flag20: bool,
    },
    /// Fill scanlines as Tzoutput `0x80` + `0xa0` pairs (not SVG raster).
    Hatch {
        segs_mm: Vec<((f64, f64), (f64, f64))>,
    },
}

/// One layer of canvas geometry plus its `c5`/`c0`/`e0 11` table.
#[derive(Debug, Clone)]
pub struct CanvasLayer {
    pub header: LayerHeaderSpec,
    pub geom: Vec<CanvasGeom>,
    /// Engrave scan pitch (mm) from UI fill `interval` / `;KB_TW_LAYER=… interval=`.
    /// `None` → [`ENGRAVE_HATCH_PITCH_MM`] (AutoLaser 0.050 mm).
    pub hatch_pitch_mm: Option<f64>,
}

/// `cd 01 <sub>`: Cut = `00`, Engrave = `02` (Tzoutput + Tzoutput-v2 Work tab).
pub fn cd_sub_for_engrave(engrave: bool) -> u8 {
    if engrave {
        2
    } else {
        0
    }
}

/// `e0 11` payload from AutoLaser 0-based layer id (Work tab Layer N → `N-1`)
/// and this id’s rank among **sorted unique** ids in the job (`7f` at bytes 3,5,7).
///
/// Tzoutput-v2 layer 9 (id `8`, rank 2) also stores `0x66` at byte 5; that byte is
/// not emitted here (**unknown**, not copied).
pub fn e0_11_for_layer(layer_id_0: u8, rank: usize) -> [u8; 8] {
    let mut p = [0u8; 8];
    p[1] = layer_id_0;
    let slot = 3 + 2 * rank.min(2);
    p[slot] = 0x7F;
    p
}

/// First-layer `e0 11` that panel LCD preview accepts (USB Tzoutput oval / fixed KIZAMU).
/// Non-zero layer-id ranking alone was seen with a blank preview when paths were `81`.
pub fn e0_11_panel_lcd() -> [u8; 8] {
    [0u8; 8]
}

/// Cut params matching the LCD-proven KIZAMU / USB Tzoutput oval table:
/// `c5` 7000/100000; `c0` id1=0, id2=3276 (and mirrored 15–18 via apply).
pub fn panel_lcd_cut_params() -> ScaffoldCutParams {
    ScaffoldCutParams {
        power_14bit: 0,
        power_14bit_ch2: Some(3276),
        feed_sub2: 7_000,
        feed_sub4: VENDOR_CUT_FEED_SUB4,
    }
}

/// Path-bearing header. `layer_id_0` is `;KB_TW_LAYER=` / AutoLaser UI−1.
/// `rank` is this id’s index in the sorted unique layer-id set.
pub fn path_layer_header(layer_id_0: usize) -> LayerHeaderSpec {
    path_layer_header_at(layer_id_0, 0, false, ScaffoldCutParams::default())
}

pub fn path_layer_header_cut(index: usize, cut: ScaffoldCutParams) -> LayerHeaderSpec {
    path_layer_header_at(index, 0, false, cut)
}

pub fn path_layer_header_at(
    layer_id_0: usize,
    rank: usize,
    engrave: bool,
    cut: ScaffoldCutParams,
) -> LayerHeaderSpec {
    LayerHeaderSpec {
        cd_sub: cd_sub_for_engrave(engrave),
        e0_11: e0_11_for_layer(layer_id_0.min(0x7F) as u8, rank),
        cut,
    }
}

fn geom_points_mm(g: &CanvasGeom) -> Vec<(f64, f64)> {
    match g {
        CanvasGeom::Polyline { pts_mm, .. } => pts_mm.clone(),
        CanvasGeom::Circle {
            cx_mm, cy_mm, r_mm, ..
        } => vec![
            (*cx_mm - *r_mm, *cy_mm - *r_mm),
            (*cx_mm + *r_mm, *cy_mm + *r_mm),
        ],
        CanvasGeom::Hatch { segs_mm } => segs_mm
            .iter()
            .flat_map(|&(a, b)| [a, b])
            .collect(),
    }
}

/// Axis-aligned bounds of every primitive, millimetres.
pub fn canvas_bounds_mm(layers: &[CanvasLayer]) -> Option<(f64, f64, f64, f64)> {
    let mut any = false;
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    for layer in layers {
        for g in &layer.geom {
            for (x, y) in geom_points_mm(g) {
                any = true;
                min_x = min_x.min(x);
                min_y = min_y.min(y);
                max_x = max_x.max(x);
                max_y = max_y.max(y);
            }
        }
    }
    if any {
        Some((min_x, min_y, max_x, max_y))
    } else {
        None
    }
}

fn pt_um(p: (f64, f64), origin_mm: (f64, f64)) -> (i64, i64) {
    (mm_to_units(p.0 - origin_mm.0), mm_to_units(p.1 - origin_mm.1))
}

/// Sample a circle in µm, start east of centre, CCW, last point = start.
pub fn sample_circle_um(cx: i64, cy: i64, r: i64, steps: u32) -> ((i64, i64), Vec<(i64, i64)>) {
    let n = steps.max(3);
    let start = (cx + r, cy);
    let mut pts = Vec::with_capacity(n as usize);
    for i in 1..=n {
        let t = (i as f64) / (n as f64) * std::f64::consts::TAU;
        let x = cx as f64 + r as f64 * t.cos();
        let y = cy as f64 + r as f64 * t.sin();
        pts.push((x.round() as i64, y.round() as i64));
    }
    (start, pts)
}

/// True when first/last points are within `tol_mm` (closed ring).
pub fn polyline_closed_mm(pts: &[(f64, f64)], tol_mm: f64) -> bool {
    if pts.len() < 3 {
        return false;
    }
    let (ax, ay) = pts[0];
    let (bx, by) = pts[pts.len() - 1];
    (ax - bx).hypot(ay - by) <= tol_mm
}

/// Horizontal L→R scanline fill of a closed polygon (even-odd edge pairs).
///
/// Pitch matches AutoLaser Engrave accuracy (`ENGRAVE_HATCH_PITCH_MM` = 0.050 mm).
/// Y samples start at `ymin + pitch/2` (same bias as KB `fillLines`).
pub fn polygon_hatch_segs_mm(
    pts: &[(f64, f64)],
    pitch_mm: f64,
) -> Vec<((f64, f64), (f64, f64))> {
    let pitch = pitch_mm.max(1e-6);
    if pts.len() < 3 {
        return Vec::new();
    }
    let n = if polyline_closed_mm(pts, CIRCLE_FIT_CLOSE_MM) {
        pts.len() - 1
    } else {
        pts.len()
    };
    if n < 3 {
        return Vec::new();
    }
    let ring = &pts[..n];

    let mut ymin = f64::INFINITY;
    let mut ymax = f64::NEG_INFINITY;
    for &(x, y) in ring {
        let _ = x;
        ymin = ymin.min(y);
        ymax = ymax.max(y);
    }
    if !(ymax > ymin) {
        return Vec::new();
    }

    let mut edges: Vec<(f64, f64, f64, f64)> = Vec::with_capacity(n);
    for i in 0..n {
        let a = ring[i];
        let c = ring[(i + 1) % n];
        if (a.1 - c.1).abs() < 1e-12 {
            continue;
        }
        let (lo, hi) = if a.1 < c.1 { (a, c) } else { (c, a) };
        edges.push((lo.1, hi.1, lo.0, (hi.0 - lo.0) / (hi.1 - lo.1)));
    }
    if edges.is_empty() {
        return Vec::new();
    }

    let mut out = Vec::new();
    let mut y = ymin + pitch * 0.5;
    while y < ymax {
        let mut xs: Vec<f64> = Vec::new();
        for &(y0, y1, x0, dxdy) in &edges {
            if y0 <= y && y1 > y {
                xs.push(x0 + (y - y0) * dxdy);
            }
        }
        xs.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let mut i = 0;
        while i + 1 < xs.len() {
            let x0 = xs[i];
            let x1 = xs[i + 1];
            if x1 - x0 > 1e-4 {
                out.push(((x0.min(x1), y), (x0.max(x1), y)));
            }
            i += 2;
        }
        y += pitch;
    }
    out
}

/// Engrave (`cd 02`) closed polylines → dense `80`/`a0` hatch when fill is missing/sparse.
///
/// Keeps outlines. Leaves intentional dense G-code hatch alone (AABB Engrave / UI fill).
/// Replaces sample/sparse hatch (SVG `fill:none` → one seg) with full polygon fill at
/// each layer’s [`CanvasLayer::hatch_pitch_mm`] (default [`ENGRAVE_HATCH_PITCH_MM`]).
pub fn expand_engrave_closed_hatch(layers: &mut [CanvasLayer]) {
    for layer in layers {
        if layer.header.cd_sub != 2 {
            continue;
        }
        let pitch = layer
            .hatch_pitch_mm
            .unwrap_or(ENGRAVE_HATCH_PITCH_MM)
            .max(0.01);
        let mut filled: Vec<((f64, f64), (f64, f64))> = Vec::new();
        let mut expected = 0usize;
        for g in &layer.geom {
            if let CanvasGeom::Polyline { pts_mm, .. } = g {
                if polyline_closed_mm(pts_mm, CIRCLE_FIT_CLOSE_MM) {
                    let segs = polygon_hatch_segs_mm(pts_mm, pitch);
                    expected = expected.max(segs.len());
                    filled.extend(segs);
                }
            }
        }
        if filled.is_empty() {
            continue;
        }
        let existing: usize = layer
            .geom
            .iter()
            .map(|g| match g {
                CanvasGeom::Hatch { segs_mm } => segs_mm.len(),
                _ => 0,
            })
            .sum();
        // Dense hatch already present (G-code fill / AABB Engrave) — keep it.
        if existing >= 10 && existing * 2 >= expected {
            continue;
        }
        layer.geom.retain(|g| !matches!(g, CanvasGeom::Hatch { .. }));
        layer.geom.push(CanvasGeom::Hatch { segs_mm: filled });
    }
}

/// Translate canvas millimetres (minus `origin_mm`) into [`PathOp`]s.
pub fn canvas_geom_to_ops(geom: &[CanvasGeom], origin_mm: (f64, f64)) -> Vec<PathOp> {
    let mut out = Vec::new();
    for g in geom {
        match g {
            CanvasGeom::Polyline { pts_mm, flag20 } => {
                if pts_mm.is_empty() {
                    continue;
                }
                let start = pt_um(pts_mm[0], origin_mm);
                let rest: Vec<_> = pts_mm[1..].iter().map(|p| pt_um(*p, origin_mm)).collect();
                // AutoLaser 100×50 rect: `80` + `a0` absolute corners (not Rel14).
                if polyline_is_axis_aligned(start, &rest) {
                    out.extend(polyline_abs_a0_path_ops(start, &rest));
                } else {
                    out.extend(polyline_path_ops(start, &rest, *flag20));
                }
            }
            CanvasGeom::Circle {
                cx_mm,
                cy_mm,
                r_mm,
                steps,
                flag20,
            } => {
                let c = pt_um((*cx_mm, *cy_mm), origin_mm);
                let r = mm_to_units(*r_mm);
                let (start, pts) = sample_circle_um(c.0, c.1, r, *steps);
                out.extend(polyline_path_ops(start, &pts, *flag20));
            }
            CanvasGeom::Hatch { segs_mm } => {
                let segs: Vec<_> = segs_mm
                    .iter()
                    .map(|&(a, b)| {
                        let p0 = pt_um(a, origin_mm);
                        let p1 = pt_um(b, origin_mm);
                        (p0.0, p0.1, p1.0, p1.1)
                    })
                    .collect();
                out.extend(hatch_path_ops(&segs));
            }
        }
    }
    out
}

/// Closed G1 chord ring → [`CanvasGeom::Circle`] when ≥ this many vertices.
const CIRCLE_FIT_MIN_PTS: usize = 48;
/// Max relative radius error for circle fit (vs mean r).
const CIRCLE_FIT_R_TOL: f64 = 0.02;
/// Max gap (mm) between first/last point to treat as closed.
const CIRCLE_FIT_CLOSE_MM: f64 = 0.05;

/// Fit a circle to a closed polyline (SVG/G-code chord rings → vendor `0xa1` packing).
pub fn fit_circle_mm(pts: &[(f64, f64)]) -> Option<(f64, f64, f64)> {
    let n = pts.len();
    if n < CIRCLE_FIT_MIN_PTS {
        return None;
    }
    let (x0, y0) = pts[0];
    let (x1, y1) = pts[n - 1];
    if (x0 - x1).hypot(y0 - y1) > CIRCLE_FIT_CLOSE_MM {
        return None;
    }
    let body = &pts[..n - 1];
    if body.len() < CIRCLE_FIT_MIN_PTS - 1 {
        return None;
    }
    let cx = body.iter().map(|p| p.0).sum::<f64>() / body.len() as f64;
    let cy = body.iter().map(|p| p.1).sum::<f64>() / body.len() as f64;
    let rs: Vec<f64> = body.iter().map(|p| (p.0 - cx).hypot(p.1 - cy)).collect();
    let r = rs.iter().sum::<f64>() / rs.len() as f64;
    if r < 0.5 {
        return None;
    }
    if rs.iter().any(|&ri| (ri - r).abs() / r > CIRCLE_FIT_R_TOL) {
        return None;
    }
    Some((cx, cy, r))
}

/// Vendor `c5` sub=4 on 100×50 Cut sweeps (2026-12-13): always **100000**.
/// `c5` sub=2 = cut speed in µm/s (= mm/s × 1000).
pub const VENDOR_CUT_FEED_SUB4: i64 = 100_000;

/// Per-layer min/max power (0..=100, TopWisdom `sMax=100`) and F (mm/min) → `c0`/`c5`.
///
/// AutoLaser 100×50 rectangle sweep (file-only): `c0` id1 = **min** %, id2 = **max** %;
/// `c5` sub2 = speed µm/s; sub4 = [`VENDOR_CUT_FEED_SUB4`]. Does **not** take job-wide max.
pub fn cut_params_from_layer_sf(s: f64, f_mm_min: f64) -> ScaffoldCutParams {
    cut_params_from_layer_smin_smax(s, s, f_mm_min)
}

/// Like [`cut_params_from_layer_sf`] with separate min/max power (AutoLaser Work tab).
pub fn cut_params_from_layer_smin_smax(s_min: f64, s_max: f64, f_mm_min: f64) -> ScaffoldCutParams {
    let mut cut = ScaffoldCutParams::default();
    let lo = s_min.clamp(0.0, 100.0).min(s_max.clamp(0.0, 100.0));
    let hi = s_max.clamp(0.0, 100.0).max(lo);
    if hi > 0.0 {
        let pmin = per_mille_to_14bit((lo * 10.0) as u32) as i64;
        let pmax = per_mille_to_14bit((hi * 10.0) as u32) as i64;
        cut.power_14bit = pmin;
        cut.power_14bit_ch2 = Some(pmax);
    }
    if f_mm_min > 0.0 {
        // F mm/min → µm/s (AutoLaser cut speed field).
        let feed = ((f_mm_min / 60.0) * 1000.0 + 0.5) as i64;
        cut.feed_sub2 = feed.max(0);
        cut.feed_sub4 = VENDOR_CUT_FEED_SUB4;
    }
    cut
}

/// Engrave / hatch layer: same power map as Cut, but **both** `c5` slots = speed µm/s
/// (`base-rectnagle-engrave.out`: 300000/300000 at 300 mm/s).
pub fn engrave_params_from_layer_smin_smax(
    s_min: f64,
    s_max: f64,
    f_mm_min: f64,
) -> ScaffoldCutParams {
    let mut cut = cut_params_from_layer_smin_smax(s_min, s_max, f_mm_min);
    if cut.feed_sub2 > 0 {
        cut.feed_sub4 = cut.feed_sub2;
    }
    cut
}

struct LayerAcc {
    geom: Vec<CanvasGeom>,
    poly: Vec<(f64, f64)>,
    /// Explicit Work-tab min/max when `;KB_TW_LAYER=… sMin=… sMax=…` is present.
    s_min: Option<f64>,
    s_max: Option<f64>,
    /// Fill line interval (mm) from `;KB_TW_LAYER=… interval=`.
    interval: Option<f64>,
    max_s: f64,
    max_f: f64,
}

impl LayerAcc {
    fn new() -> Self {
        Self {
            geom: Vec::new(),
            poly: Vec::new(),
            s_min: None,
            s_max: None,
            interval: None,
            max_s: 0.0,
            max_f: 0.0,
        }
    }

    fn push_hatch_seg(&mut self, a: (f64, f64), b: (f64, f64)) {
        if let Some(CanvasGeom::Hatch { segs_mm }) = self.geom.last_mut() {
            segs_mm.push((a, b));
            return;
        }
        self.geom.push(CanvasGeom::Hatch {
            segs_mm: vec![(a, b)],
        });
    }

    fn flush_poly(&mut self) {
        if self.poly.len() == 2 {
            let a = self.poly[0];
            let b = self.poly[1];
            // Isolated horizontal G1 (KB scan fill) → Tzoutput `80`/`a0`.
            if (a.1 - b.1).abs() < 1e-9 && (a.0 - b.0).abs() > 1e-9 {
                self.push_hatch_seg(a, b);
                self.poly.clear();
                return;
            }
        }
        if self.poly.len() >= 2 {
            let pts = std::mem::take(&mut self.poly);
            // Closed chord ring → Circle sampled to CURVE_TOLERANCE_MM, else polyline.
            if let Some((cx, cy, r)) = fit_circle_mm(&pts) {
                self.geom.push(CanvasGeom::Circle {
                    cx_mm: cx,
                    cy_mm: cy,
                    r_mm: r,
                    steps: circle_steps_mm(r),
                    flag20: true,
                });
            } else {
                // Cut-flagged Rel14 (`a1`/`a2`). Bare `81` Saves were blank on panel LCD;
                // fixed KIZAMU with `a1` previewed (2026-12-13 America/Tijuana).
                self.geom.push(CanvasGeom::Polyline {
                    pts_mm: pts,
                    flag20: true,
                });
            }
        } else {
            self.poly.clear();
        }
    }

    fn has_hatch(&self) -> bool {
        self.geom.iter().any(|g| matches!(g, CanvasGeom::Hatch { .. }))
    }

    fn into_canvas_layer(mut self, layer_id_0: usize, rank: usize) -> Option<CanvasLayer> {
        self.flush_poly();
        if self.geom.is_empty() {
            return None;
        }
        let engrave = self.has_hatch();
        let s_max = self.s_max.unwrap_or(self.max_s);
        let s_min = self.s_min.unwrap_or(s_max);
        let mut cut = if engrave {
            engrave_params_from_layer_smin_smax(s_min, s_max, self.max_f)
        } else {
            cut_params_from_layer_smin_smax(s_min, s_max, self.max_f)
        };
        // Panel LCD: keep a non-zero power slot like the fixed KIZAMU (ch2=3276) when
        // the job had no S — zero tables previewed blank with bare paths.
        if cut.power_14bit == 0 && cut.power_14bit_ch2.unwrap_or(0) == 0 {
            cut.power_14bit_ch2 = Some(3276);
        }
        if cut.feed_sub2 == 0 {
            cut.feed_sub2 = 7_000;
            cut.feed_sub4 = VENDOR_CUT_FEED_SUB4;
        }
        // `e0 11` keeps layer-id ranking here; [`build_job_out_from_canvas`] zeros the
        // first emitted layer (LCD-proven USB Tzoutput / fixed KIZAMU).
        Some(CanvasLayer {
            header: path_layer_header_at(layer_id_0, rank, engrave, cut),
            geom: self.geom,
            hatch_pitch_mm: self.interval.filter(|v| *v > 0.0),
        })
    }
}

/// `;KB_TW_LAYER=<id> …` plus optional `sMin=` / `sMax=` / `interval=` (mm).
fn parse_kb_tw_layer(line: &str) -> Option<(i32, Option<f64>, Option<f64>, Option<f64>)> {
    let t = line.trim();
    let rest = if let Some(r) = t.strip_prefix(";KB_TW_LAYER=") {
        r
    } else {
        t.strip_prefix("; KZB1 layer ")?
    };
    let mut parts = rest.split_whitespace();
    let id: i32 = parts.next()?.parse().ok()?;
    let mut s_min = None;
    let mut s_max = None;
    let mut interval = None;
    for tok in parts {
        if let Some(v) = tok.strip_prefix("sMin=") {
            s_min = v.parse().ok();
        } else if let Some(v) = tok.strip_prefix("sMax=") {
            s_max = v.parse().ok();
        } else if let Some(v) = tok.strip_prefix("interval=") {
            interval = v.parse().ok();
        }
    }
    Some((id, s_min, s_max, interval))
}

/// Split G-code into one [`CanvasLayer`] per `;KB_TW_LAYER=` (KizamuBeam UI layer).
/// Without markers, all cut moves are layer 0. G0 / S0 are travel (break polyline).
/// Isolated horizontal G1 cuts become hatch (`0x80`+`0xa0`); outlines stay polylines.
pub fn canvas_layers_from_gcode(lines: &[String]) -> Result<Vec<CanvasLayer>, String> {
    let mut layers: Vec<(i32, LayerAcc)> = Vec::new();
    let mut cur_id = 0i32;
    let mut acc = LayerAcc::new();
    let mut cx = 0.0f64;
    let mut cy = 0.0f64;
    let mut s = 0.0f64;
    let mut f = 0.0f64;
    let mut g1 = false;

    let flush_layer = |id: i32, acc: LayerAcc, layers: &mut Vec<(i32, LayerAcc)>| {
        if !acc.geom.is_empty() || acc.poly.len() >= 2 {
            layers.push((id, acc));
        }
    };

    for raw in lines {
        let l = raw.trim();
        if l.is_empty() {
            continue;
        }
        if let Some((id, s_min, s_max, interval)) = parse_kb_tw_layer(l) {
            acc.flush_poly();
            flush_layer(cur_id, acc, &mut layers);
            acc = LayerAcc::new();
            acc.s_min = s_min;
            acc.s_max = s_max;
            acc.interval = interval;
            cur_id = id;
            continue;
        }
        if l.starts_with(';') {
            continue;
        }
        let mut nx = cx;
        let mut ny = cy;
        let mut is_move = false;
        for tok in l.split_whitespace() {
            if tok == "G0" || tok == "G00" {
                g1 = false;
                is_move = true;
            } else if tok == "G1" || tok == "G01" {
                g1 = true;
                is_move = true;
            } else if let Some(v) = tok.strip_prefix('X').and_then(|t| t.parse().ok()) {
                nx = v;
                is_move = true;
            } else if let Some(v) = tok.strip_prefix('Y').and_then(|t| t.parse().ok()) {
                ny = v;
                is_move = true;
            } else if let Some(v) = tok.strip_prefix('S').and_then(|t| t.parse().ok()) {
                s = v;
            } else if let Some(v) = tok.strip_prefix('F').and_then(|t| t.parse().ok()) {
                f = v;
            }
        }
        if !is_move {
            continue;
        }
        let cut = g1 && s > 0.0;
        if cut {
            acc.max_s = acc.max_s.max(s);
            acc.max_f = acc.max_f.max(f);
            if acc.poly.is_empty() {
                acc.poly.push((cx, cy));
            }
            acc.poly.push((nx, ny));
        } else {
            acc.flush_poly();
        }
        cx = nx;
        cy = ny;
    }
    acc.flush_poly();
    flush_layer(cur_id, acc, &mut layers);

    for (_, acc) in &mut layers {
        acc.flush_poly();
    }
    // Tzoutput-v2 file order: Cuts first, then Engrave (stable within each).
    layers.sort_by(|a, b| {
        let ae = u8::from(a.1.has_hatch());
        let be = u8::from(b.1.has_hatch());
        ae.cmp(&be)
    });

    let mut ids: Vec<i32> = layers.iter().map(|(id, _)| *id).collect();
    ids.sort_unstable();
    ids.dedup();
    let mut out = Vec::new();
    for (id, acc) in layers {
        let rank = ids.iter().position(|&x| x == id).unwrap_or(0);
        let lid = usize::try_from(id.max(0)).unwrap_or(0);
        if let Some(layer) = acc.into_canvas_layer(lid, rank) {
            out.push(layer);
        }
    }
    if out.is_empty() {
        return Err("keine Schnittbewegungen".into());
    }
    Ok(out)
}

/// Path `.out` from G-code (N KB layers). Save / upload / Start-when-ungated.
pub fn build_save_out_from_gcode(lines: &[String], default_name: &str) -> Result<Vec<u8>, String> {
    let mut filename = default_name.to_string();
    for raw in lines {
        if let Some(name) = raw.trim().strip_prefix(";KB_OUT=") {
            filename = name.trim().to_string();
            break;
        }
    }
    let layers = canvas_layers_from_gcode(lines)?;
    build_job_out_from_canvas(&filename, &layers)
}

/// Emit an on-disk XOR `.out` from canvas layers. Extents from geometry bbox.
/// Layer order matches Tzoutput-v2: **Cuts before Engrave** (stable). Start is **not** this function.
///
/// Engrave closed polylines get dense hatch (layer interval / 0.050 mm) when fill is sparse.
pub fn build_job_out_from_canvas(filename: &str, layers: &[CanvasLayer]) -> Result<Vec<u8>, String> {
    let mut expanded = layers.to_vec();
    expand_engrave_closed_hatch(&mut expanded);
    let mut ordered: Vec<&CanvasLayer> = expanded.iter().collect();
    ordered.sort_by(|a, b| {
        u8::from(a.header.cd_sub != 0).cmp(&u8::from(b.header.cd_sub != 0))
    });
    let (min_x, min_y, max_x, max_y) =
        canvas_bounds_mm(&expanded).ok_or_else(|| "no canvas geometry".to_string())?;
    let width = (max_x - min_x).abs().max(1.0);
    let height = (max_y - min_y).abs().max(1.0);
    let origin = (min_x, min_y);
    let ops: Vec<Vec<PathOp>> = ordered
        .iter()
        .map(|l| canvas_geom_to_ops(&l.geom, origin))
        .collect();
    if ops.iter().all(|o| o.is_empty()) {
        return Err("no path ops from canvas geometry".into());
    }
    let mut headers: Vec<LayerHeaderSpec> = ordered.iter().map(|l| l.header).collect();
    // Lock LCD-proven first-layer `e0 11` zeros (USB Tzoutput oval / fixed KIZAMU).
    if let Some(h) = headers.first_mut() {
        h.e0_11 = e0_11_panel_lcd();
    }
    let path_layers: Vec<PathLayer<'_>> = headers
        .iter()
        .zip(ops.iter())
        .map(|(h, o)| PathLayer {
            header: *h,
            ops: o.as_slice(),
        })
        .collect();
    build_layered_job_out(filename, width, height, &path_layers, None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::topwisdom;
    use crate::topwisdom_body::{
        decode_path_ops, first_path_offset, hatch_path_ops, inspect_out_file, op, polyline_path_ops,
        reconstruct_path_xy, BODY_SECTION_END, PathOp,
    };

    #[test]
    fn canvas_circle_polyline_hatch_emits_paths_not_bbox_only() {
        let layers = [
            CanvasLayer {
                header: path_layer_header(0),
                geom: vec![CanvasGeom::Circle {
                    cx_mm: 20.0,
                    cy_mm: 20.0,
                    r_mm: 10.0,
                    steps: 48,
                    flag20: true,
                }],
            hatch_pitch_mm: None,
        },
            CanvasLayer {
                header: path_layer_header(1),
                geom: vec![
                    CanvasGeom::Polyline {
                        pts_mm: vec![(5.0, 32.0), (35.0, 32.0), (20.0, 50.0), (5.0, 32.0)],
                        flag20: true,
                    },
                    CanvasGeom::Hatch {
                        segs_mm: vec![((10.0, 36.0), (30.0, 36.0)), ((12.0, 38.0), (28.0, 38.0))],
                    },
                ],
            hatch_pitch_mm: None,
        },
        ];
        let bytes = build_job_out_from_canvas("CANVAS", &layers).expect("emit");
        let (name, w, h) = inspect_out_file(&bytes).expect("inspect");
        assert_eq!(name, "CANVAS");
        assert!((w - 30.0).abs() < 0.02, "w={w}");
        assert!((h - 40.0).abs() < 0.02, "h={h}");

        let f = topwisdom::decode(&bytes).expect("decode");
        let e2 = f
            .body
            .windows(2)
            .filter(|w| *w == [op::MARKER, 0x02])
            .count();
        assert_eq!(e2, 2, "layer-B header + section-end");
        assert!(f.body.ends_with(&BODY_SECTION_END));

        let path0 = first_path_offset(&f.body).expect("path0");
        let layer_b_at = f.body[path0..]
            .windows(2)
            .position(|w| w == [op::MARKER, 0x02])
            .map(|i| path0 + i)
            .expect("layer B e2 02");
        let circle = decode_path_ops(&f.body[path0..layer_b_at]).expect("circle ops");
        let xy = reconstruct_path_xy(&circle);
        assert!(xy.len() >= 48);
        let ring: Vec<_> = xy.iter().skip(2).copied().collect();
        let mx: i64 = ring.iter().map(|p| p.0).sum::<i64>() / ring.len() as i64;
        let my: i64 = ring.iter().map(|p| p.1).sum::<i64>() / ring.len() as i64;
        assert!((mx - 15_000).abs() < 80, "mx={mx}");
        assert!((my - 10_000).abs() < 80, "my={my}");
        assert_eq!(xy[0], *xy.last().unwrap());

        let path1 = layer_b_at + 80;
        let end = f.body.len() - BODY_SECTION_END.len();
        let layer_b = decode_path_ops(&f.body[path1..end]).expect("layer B");
        assert!(layer_b.iter().any(|o| matches!(o, PathOp::PairA0 { .. })));
        let n_a0 = layer_b
            .iter()
            .filter(|o| matches!(o, PathOp::PairA0 { .. }))
            .count();
        assert_eq!(n_a0, 2);

        let mut i = 0;
        let mut saw_zero_power = false;
        while i + 4 <= f.body.len() {
            if f.body[i] == op::PARAM && f.body[i + 1] == 0x01 {
                assert_eq!(&f.body[i + 2..i + 4], &[0, 0], "no invented fire");
                saw_zero_power = true;
                break;
            }
            i += 1;
        }
        assert!(saw_zero_power);
    }

    #[test]
    fn hatch_ops_are_abs_then_a0() {
        let ops = hatch_path_ops(&[(1000, 2000, 5000, 2000), (5000, 2050, 1000, 2050)]);
        assert_eq!(
            ops,
            vec![
                PathOp::AbsXy { x: 1000, y: 2000 },
                PathOp::RelX {
                    dx: 0,
                    flag20: false
                },
                PathOp::PairA0 { a: 5000, b: 2000 },
                // second line forced L→R
                PathOp::AbsXy { x: 1000, y: 2050 },
                PathOp::PairA0 { a: 5000, b: 2050 },
            ]
        );
    }

    #[test]
    fn polyline_subdivides_when_step_exceeds_14bit() {
        let ops = polyline_path_ops((0, 0), &[(20_000, 0)], false);
        // Start Abs only — long edge must be Rel14 chunks, not a mid-path Abs jump.
        assert!(matches!(ops[0], PathOp::AbsXy { x: 0, y: 0 }));
        assert!(!ops[2..].iter().any(|o| matches!(o, PathOp::AbsXy { .. })));
        assert!(ops.iter().any(|o| matches!(
            o,
            PathOp::RelX {
                flag20: true,
                ..
            }
        )));
        let xy = reconstruct_path_xy(&ops);
        assert_eq!(*xy.last().unwrap(), (20_000, 0));
    }

    #[test]
    fn long_triangle_edges_emit_cut_flagged_rel_not_abs_only() {
        // Inkscape "triangle" hex path edges ~29 mm — same failure mode as kizamu.out L-B.
        let layers = [CanvasLayer {
            header: path_layer_header(0),
            geom: vec![CanvasGeom::Polyline {
                pts_mm: vec![
                    (29.201, 50.578),
                    (43.803, 25.289),
                    (58.403, 0.0),
                    (29.201, 0.0),
                    (0.0, 0.0),
                    (14.601, 25.289),
                    (29.201, 50.578),
                ],
                flag20: false, // line style → 81/a2 like Tzoutput triangle
            }],
            hatch_pitch_mm: None,
        }];
        let bytes = build_job_out_from_canvas("TRI", &layers).expect("emit");
        let f = topwisdom::decode(&bytes).expect("decode");
        let path0 = first_path_offset(&f.body).expect("path0");
        let end = f.body.len() - BODY_SECTION_END.len();
        let ops = decode_path_ops(&f.body[path0..end]).expect("ops");
        let n_abs = ops.iter().filter(|o| matches!(o, PathOp::AbsXy { .. })).count();
        let n81 = ops
            .iter()
            .filter(|o| matches!(o, PathOp::RelXy { flag20: false, .. }))
            .count();
        let n_a2 = ops
            .iter()
            .filter(|o| matches!(o, PathOp::RelX { flag20: true, .. }))
            .count();
        assert_eq!(n_abs, 1, "only polyline start Abs, got {n_abs}");
        assert!(n81 >= 10, "expected 0x81 diagonal Rel steps, got {n81}");
        assert!(n_a2 >= 1, "pad 0x82 / axis Rel as 0xa2, got {n_a2}");
        assert!(
            !ops.iter()
                .any(|o| matches!(o, PathOp::RelXy { flag20: true, .. })),
            "line polyline must not emit circle-style 0xa1"
        );
    }

    #[test]
    fn one_layer_canvas_has_single_follow_on_trailer() {
        let layers = [CanvasLayer {
            header: path_layer_header(0),
            geom: vec![CanvasGeom::Polyline {
                pts_mm: vec![(0.0, 0.0), (10.0, 0.0), (10.0, 5.0)],
                flag20: true,
            }],
            hatch_pitch_mm: None,
        }];
        let bytes = build_job_out_from_canvas("LINE", &layers).expect("emit");
        let f = topwisdom::decode(&bytes).expect("decode");
        let e2 = f
            .body
            .windows(2)
            .filter(|w| *w == [op::MARKER, 0x02])
            .count();
        assert_eq!(e2, 1, "one-layer job: only the section-end e2 02");
        assert!(f.body.ends_with(&BODY_SECTION_END));
    }

    #[test]
    fn headers_use_autolaser_layer_id_not_emit_index() {
        let a = crate::topwisdom_body::tzoutput_layer_a_header();
        let b = crate::topwisdom_body::tzoutput_layer_b_header();
        // Work tab Layer 2 / 4 / 9 → 0-based 1 / 3 / 8
        assert_eq!(e0_11_for_layer(1, 0), a.e0_11);
        assert_eq!(e0_11_for_layer(3, 1), b.e0_11);
        assert_eq!(cd_sub_for_engrave(false), a.cd_sub);
        assert_eq!(cd_sub_for_engrave(true), b.cd_sub);
        let orange = e0_11_for_layer(8, 2);
        assert_eq!(orange[1], 0x08);
        assert_eq!(orange[7], 0x7F);
        assert_eq!(orange[5], 0x00, "generic emit does not copy vendor 0x66");
        let vendor_orange = crate::topwisdom_body::tzoutput_v2_orange_header();
        assert_eq!(vendor_orange.e0_11[5], 0x66);
        assert_eq!(vendor_orange.cd_sub, 0);
        let h_en = crate::topwisdom_body::encode_follow_on_layer_header(&path_layer_header_at(
            3,
            1,
            true,
            Default::default(),
        ));
        assert_eq!(&h_en[2..5], &[0xCD, 0x01, 0x02]);
        assert_eq!(&h_en[7..15], &e0_11_for_layer(3, 1));
        let h_cut = crate::topwisdom_body::encode_follow_on_layer_header(&path_layer_header_at(
            8,
            2,
            false,
            Default::default(),
        ));
        assert_eq!(&h_cut[2..5], &[0xCD, 0x01, 0x00]);
        assert_eq!(&h_cut[7..15], &e0_11_for_layer(8, 2));
    }

    #[test]
    fn save_rejects_travel_only_gcode() {
        let lines = ["G0 X0 Y0", "G0 X10 Y0", "G1 X10 Y5 S0"].map(str::to_string);
        let err = build_save_out_from_gcode(&lines, "DRY").unwrap_err();
        assert!(err.contains("keine Schnitt"), "{err}");
    }

    #[test]
    fn cut_params_match_autolaser_100x50_speed_power_map() {
        // Filename sweep 2026-12-13: c5 sub2 = mm/s×1000, sub4 = 100000; c0 id1=min id2=max.
        let p50 = cut_params_from_layer_smin_smax(30.0, 50.0, 3000.0);
        assert_eq!(p50.feed_sub2, 50_000);
        assert_eq!(p50.feed_sub4, VENDOR_CUT_FEED_SUB4);
        assert_eq!(p50.power_14bit, per_mille_to_14bit(300) as i64);
        assert_eq!(p50.power_14bit_ch2, Some(per_mille_to_14bit(500) as i64));
        let p150 = cut_params_from_layer_smin_smax(30.0, 50.0, 9000.0);
        assert_eq!(p150.feed_sub2, 150_000);
        assert_eq!(p150.feed_sub4, VENDOR_CUT_FEED_SUB4);
        let p5 = cut_params_from_layer_smin_smax(5.0, 5.0, 300.0);
        assert_eq!(p5.power_14bit, per_mille_to_14bit(50) as i64);
        assert_eq!(p5.power_14bit_ch2, Some(per_mille_to_14bit(50) as i64));
    }

    #[test]
    fn gcode_layer_marker_smin_smax_drives_c0_min_max() {
        // L-shape so this stays Cut (lone horizontal G1 → hatch/Engrave).
        let lines = [
            ";KB_TW_LAYER=0 sub=-1 sMin=30 sMax=50",
            "G0 X0 Y0",
            "G1 X10 Y0 S50 F3000",
            "G1 X10 Y5 S50 F3000",
        ]
        .map(str::to_string);
        let parsed = canvas_layers_from_gcode(&lines).expect("parse");
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].header.cd_sub, 0);
        let c = &parsed[0].header.cut;
        assert_eq!(c.power_14bit, per_mille_to_14bit(300) as i64);
        assert_eq!(c.power_14bit_ch2, Some(per_mille_to_14bit(500) as i64));
        assert_eq!(c.feed_sub2, 50_000);
        assert_eq!(c.feed_sub4, VENDOR_CUT_FEED_SUB4);
    }

    #[test]
    fn gcode_n_layers_map_per_layer_power_not_job_max() {
        let lines = [
            ";KB_OUT=NLAY",
            ";KB_TW_LAYER=0 sub=-1",
            "G0 X0 Y0",
            "G1 X10 Y0 S20 F1000",
            "G1 X10 Y4 S20 F1000",
            ";KB_TW_LAYER=2 sub=-1",
            "G0 X0 Y12",
            "G1 X8 Y12 S30 F2000",
            "G1 X8 Y16 S30 F2000",
            ";KB_TW_LAYER=5 sub=0",
            "G0 X0 Y20",
            "G1 X5 Y20 S10 F500",
            "G1 X5 Y24 S10 F500",
        ]
        .map(str::to_string);
        let parsed = canvas_layers_from_gcode(&lines).expect("parse");
        assert_eq!(parsed.len(), 3);
        assert_eq!(parsed[0].header.cut.power_14bit, per_mille_to_14bit(200) as i64);
        assert_eq!(parsed[1].header.cut.power_14bit, per_mille_to_14bit(300) as i64);
        assert_eq!(parsed[2].header.cut.power_14bit, per_mille_to_14bit(100) as i64);
        assert!(parsed[1].header.cut.power_14bit != parsed[0].header.cut.power_14bit);
        assert_eq!(parsed[0].header.cut.feed_sub4, VENDOR_CUT_FEED_SUB4);
        assert_eq!(parsed[0].header.e0_11[1], 0);
        assert_eq!(parsed[1].header.e0_11[1], 2);
        assert_eq!(parsed[2].header.e0_11[1], 5);
        assert_eq!(parsed[0].header.e0_11[3], 0x7F);
        assert_eq!(parsed[1].header.e0_11[5], 0x7F);
        assert_eq!(parsed[2].header.e0_11[7], 0x7F);

        let bytes = build_save_out_from_gcode(&lines, "NLAY").expect("emit");
        let f = topwisdom::decode(&bytes).expect("decode");
        let e2 = f
            .body
            .windows(2)
            .filter(|w| *w == [op::MARKER, 0x02])
            .count();
        assert_eq!(e2, 3, "two follow-on headers + trailer");
        let (name, w, h) = inspect_out_file(&bytes).expect("inspect");
        assert_eq!(name, "NLAY");
        assert!(w >= 8.0 && w <= 10.02, "w={w}");
        assert!(h >= 19.0, "h={h}");
    }

    #[test]
    fn gcode_scan_fill_becomes_hatch_outline_stays_polyline() {
        let fill = [
            "G0 X0 Y0",
            "G1 X10 Y0 S20 F1000",
            "G0 X0 Y0.2",
            "G1 X10 Y0.2 S20 F1000",
            "G0 X0 Y0.4",
            "G1 X10 Y0.4 S20 F1000",
        ]
        .map(str::to_string);
        let layers = canvas_layers_from_gcode(&fill).expect("fill");
        assert_eq!(layers.len(), 1);
        match &layers[0].geom[..] {
            [CanvasGeom::Hatch { segs_mm }] => assert_eq!(segs_mm.len(), 3),
            other => panic!("expected one coalesced hatch, got {other:?}"),
        }
        assert_eq!(layers[0].header.cd_sub, 2);
        assert_eq!(layers[0].header.cut.feed_sub2, 16_667); // 1000 mm/min
        assert_eq!(layers[0].header.cut.feed_sub4, 16_667); // Engrave dual c5
        let bytes = build_save_out_from_gcode(&fill, "FILL").expect("emit");
        let f = crate::topwisdom::decode(&bytes).expect("decode");
        let n_a0 = f.body.iter().filter(|&&b| b == op::OFFSET).count();
        assert_eq!(n_a0, 3);
        assert!(f.body.windows(3).any(|w| w == [0xCD, 0x01, 0x02]));

        let outline = [
            "G0 X0 Y0",
            "G1 X10 Y0 S20 F1000",
            "G1 X10 Y8 S20 F1000",
            "G1 X0 Y8 S20 F1000",
            "G1 X0 Y0 S20 F1000",
        ]
        .map(str::to_string);
        let ol = canvas_layers_from_gcode(&outline).expect("outline");
        assert!(ol[0].geom.iter().any(|g| matches!(g, CanvasGeom::Polyline { .. })));
        assert!(!ol[0].geom.iter().any(|g| matches!(g, CanvasGeom::Hatch { .. })));
    }

    #[test]
    fn gcode_layer_nine_cut_uses_id_8_cd_cut() {
        let lines = [
            ";KB_TW_LAYER=1 sub=-1",
            "G0 X0 Y0",
            "G1 X10 Y0 S30 F6000",
            "G1 X10 Y8 S30 F6000",
            ";KB_TW_LAYER=8 sub=-1",
            "G0 X0 Y0",
            "G1 X20 Y0 S69 F3000",
            "G1 X20 Y10 S69 F3000",
            "G1 X0 Y10 S69 F3000",
        ]
        .map(str::to_string);
        let parsed = canvas_layers_from_gcode(&lines).expect("parse");
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].header.e0_11, e0_11_for_layer(1, 0));
        assert_eq!(parsed[0].header.cd_sub, 0);
        assert_eq!(parsed[1].header.e0_11, e0_11_for_layer(8, 1));
        assert_eq!(parsed[1].header.cd_sub, 0);
        assert_eq!(
            parsed[1].header.cut.power_14bit,
            per_mille_to_14bit(690) as i64
        );
    }

    #[test]
    fn emit_order_cuts_before_engrave_like_tzoutput_v2() {
        // Work-tab order 1, 3, 8 (blue, green En, orange); file order 1, 8, 3.
        let lines = [
            ";KB_TW_LAYER=1 sub=-1",
            "G0 X0 Y0",
            "G1 X10 Y0 S30 F6000",
            "G1 X10 Y8 S30 F6000",
            ";KB_TW_LAYER=3 sub=-1",
            "G0 X0 Y12",
            "G1 X8 Y12 S20 F18000",
            "G0 X0 Y12.2",
            "G1 X8 Y12.2 S20 F18000",
            ";KB_TW_LAYER=8 sub=-1",
            "G0 X0 Y0",
            "G1 X20 Y0 S69 F3000",
            "G1 X20 Y10 S69 F3000",
        ]
        .map(str::to_string);
        let parsed = canvas_layers_from_gcode(&lines).expect("parse");
        assert_eq!(parsed.len(), 3);
        assert_eq!(parsed[0].header.e0_11[1], 1);
        assert_eq!(parsed[0].header.cd_sub, 0);
        assert_eq!(parsed[1].header.e0_11[1], 8);
        assert_eq!(parsed[1].header.cd_sub, 0);
        assert_eq!(parsed[2].header.e0_11[1], 3);
        assert_eq!(parsed[2].header.cd_sub, 2);
        let bytes = build_save_out_from_gcode(&lines, "V2ORD").expect("emit");
        let f = topwisdom::decode(&bytes).expect("decode");
        let mut ids = Vec::new();
        let mut i = 0;
        while i + 10 <= f.body.len() {
            if f.body[i] == op::E_PARAM && f.body[i + 1] == 0x11 {
                ids.push(f.body[i + 3]);
                i += 10;
                continue;
            }
            i += 1;
        }
        // First emitted layer forces LCD `e0 11` zeros; follow-ons keep AutoLaser ids.
        assert_eq!(ids, vec![0, 8, 3], "e0 11 ids in body order (LCD first=0)");
    }

    fn rect_fixture(name: &str) -> Option<Vec<u8>> {
        // Vendor captures live in a sibling protocol tree, not in this repository.
        let p = format!(
            "{}/../../../tl410-protocol/ground-truth/rectangle-100x50/{}",
            env!("CARGO_MANIFEST_DIR"),
            name
        );
        match std::fs::read(&p) {
            Ok(b) => Some(b),
            Err(_) => {
                eprintln!("skip: missing vendor fixture {p}");
                None
            }
        }
    }

    fn walk_c5_c0(body: &[u8]) -> (Vec<(u8, i64)>, Vec<(u8, i64)>) {
        use crate::topwisdom_body::decode_5x7;
        let mut c5 = Vec::new();
        let mut c0 = Vec::new();
        let mut i = 0;
        while i < body.len() {
            if body[i] == op::FEED && i + 7 <= body.len() {
                if let Some(v) = decode_5x7(&body[i + 2..i + 7]) {
                    c5.push((body[i + 1], v));
                }
                i += 7;
                continue;
            }
            if body[i] == op::PARAM && i + 4 <= body.len() {
                // Power table is unsigned 14-bit (50% = 8192; signed 14-bit would negate).
                let u = ((body[i + 2] as i64 & 0x7F) << 7) | (body[i + 3] as i64 & 0x7F);
                c0.push((body[i + 1], u));
                i += 4;
                continue;
            }
            i += 1;
        }
        (c5, c0)
    }

    #[test]
    fn autolaser_100x50_speed_power_sweep_locks_c5_c0_and_path() {
        // Filename "5cutspeed" encodes 15 mm/s (15000) — bytes win over name.
        let cases: &[(&str, i64, i64, i64)] = &[
            (
                "base-rectnagle-100x50-50-50cutspeed-50maxpw.out",
                50_000,
                per_mille_to_14bit(300) as i64,
                per_mille_to_14bit(500) as i64,
            ),
            (
                "base-rectnagle-100x50-50-150cutspeed-50maxpw.out",
                150_000,
                per_mille_to_14bit(300) as i64,
                per_mille_to_14bit(500) as i64,
            ),
            (
                "base-rectnagle-100x50-50-5cutspeed-50maxpw.out",
                15_000,
                per_mille_to_14bit(300) as i64,
                per_mille_to_14bit(500) as i64,
            ),
            (
                "base-rectnagle-100x50-50-50cutspeed-5maxpw.out",
                50_000,
                per_mille_to_14bit(50) as i64,
                per_mille_to_14bit(50) as i64,
            ),
            (
                "base-rectnagle-100x50-50-50cutspeed-95maxpw.out",
                50_000,
                per_mille_to_14bit(300) as i64,
                per_mille_to_14bit(950) as i64,
            ),
        ];
        for &(name, feed2, pmin, pmax) in cases {
            let Some(raw) = rect_fixture(name) else { return }; 
            let f = topwisdom::decode(&raw).expect(name);
            assert_eq!(f.body.len(), 394, "{name}");
            let (c5, c0) = walk_c5_c0(&f.body);
            assert!(
                c5.iter().any(|&(s, v)| s == 2 && v == feed2),
                "{name} c5 sub2 want {feed2} got {c5:?}"
            );
            assert!(
                c5.iter().any(|&(s, v)| s == 4 && v == VENDOR_CUT_FEED_SUB4),
                "{name} c5 sub4"
            );
            let id1 = c0.iter().find(|&&(id, _)| id == 1).map(|c| c.1);
            let id2 = c0.iter().find(|&&(id, _)| id == 2).map(|c| c.1);
            assert_eq!(id1, Some(pmin), "{name} c0 id1");
            assert_eq!(id2, Some(pmax), "{name} c0 id2");

            let path0 = first_path_offset(&f.body).expect("path");
            let end = f.body.len() - BODY_SECTION_END.len();
            let ops = decode_path_ops(&f.body[path0..end]).expect("ops");
            assert_eq!(
                ops,
                vec![
                    PathOp::AbsXy { x: 0, y: 0 },
                    PathOp::RelX {
                        dx: 0,
                        flag20: false
                    },
                    PathOp::PairA0 { a: 0, b: 50_000 },
                    PathOp::PairA0 {
                        a: 100_000,
                        b: 50_000
                    },
                    PathOp::PairA0 { a: 100_000, b: 0 },
                    PathOp::PairA0 { a: 0, b: 0 },
                ],
                "{name} path"
            );
            assert!(
                !ops.iter().any(|o| matches!(
                    o,
                    PathOp::RelXy { .. }
                        | PathOp::RelX {
                            flag20: true,
                            ..
                        }
                        | PathOp::RelY { .. }
                )),
                "{name}: no cut-flagged 81/a1/a2 on AABB rect"
            );
        }
    }

    #[test]
    fn autolaser_100x50_engrave_locks_cd02_c5_c0_and_hatch_pitch() {
        // Layer 9 Engraving, 300 mm/s, X uni, accuracy 0.050 mm, L1 20–40 %.
        // Hatch is secondary to cut-path encode — lock vendor facts only.
        let Some(raw) = rect_fixture("base-rectnagle-engrave.out") else { return }; 
        let f = topwisdom::decode(&raw).expect("eng");
        assert_eq!(f.body.len(), 22_361);
        let (c5, c0) = walk_c5_c0(&f.body);
        assert!(c5.iter().any(|&(s, v)| s == 2 && v == 300_000), "{c5:?}");
        assert!(c5.iter().any(|&(s, v)| s == 4 && v == 300_000), "{c5:?}");
        // Vendor 20%/40% encode as 3276/6553 (not per_mille_to_14bit rounding).
        assert_eq!(c0.iter().find(|&&(id, _)| id == 1).map(|c| c.1), Some(3276));
        assert_eq!(c0.iter().find(|&&(id, _)| id == 2).map(|c| c.1), Some(6553));
        assert!(
            f.body.windows(3).any(|w| w == [0xCD, 0x01, 0x02]),
            "cd 01 02 Engrave"
        );
        assert!(
            f.body[258..266] == [0x00, 0x08, 0x00, 0x00, 0x00, 0x66, 0x00, 0x7F],
            "e0 11 Layer 9 payload"
        );
        let path0 = first_path_offset(&f.body).expect("path");
        let end = f.body.len() - BODY_SECTION_END.len();
        let ops = decode_path_ops(&f.body[path0..end]).expect("ops");
        let n80 = ops
            .iter()
            .filter(|o| matches!(o, PathOp::AbsXy { .. }))
            .count();
        let na0 = ops
            .iter()
            .filter(|o| matches!(o, PathOp::PairA0 { .. }))
            .count();
        assert_eq!(n80, 1001);
        assert_eq!(na0, 1001);
        // Lead-in: 80(0,0) 82  a0(100000,0); then 80(0,50) a0(100000,50) …
        assert!(matches!(ops[0], PathOp::AbsXy { x: 0, y: 0 }));
        assert!(matches!(ops[1], PathOp::RelX { dx: 0, flag20: false }));
        assert!(matches!(
            ops[2],
            PathOp::PairA0 {
                a: 100_000,
                b: 0
            }
        ));
        assert!(matches!(ops[3], PathOp::AbsXy { x: 0, y: 50 }));
        assert!(matches!(
            ops[4],
            PathOp::PairA0 {
                a: 100_000,
                b: 50
            }
        ));
        // accuracy 0.050 mm → 50 µm pitch; 1001 uni-X lines covering 0..50 mm.
        let mut ys = Vec::new();
        for w in ops.windows(2) {
            if let (PathOp::AbsXy { x: 0, y }, PathOp::PairA0 { a: 100_000, b }) = (w[0], w[1]) {
                assert_eq!(y, b);
                ys.push(y);
            }
        }
        assert_eq!(ys.len(), 1000, "80+a0 pairs after lead-in a0");
        // include lead-in y=0
        assert_eq!(ys[0], 50);
        assert_eq!(*ys.last().unwrap(), 50_000);
        assert!(ys.windows(2).all(|w| w[1] - w[0] == 50));
    }

    #[test]
    fn gcode_chord_ring_becomes_circle_a1_not_polyline_81() {
        // 64-gon ≈ circle → CanvasGeom::Circle sampled to CURVE_TOLERANCE_MM.
        let mut lines = vec![
            ";KB_OUT=CIR".into(),
            ";KB_TW_LAYER=0 sub=-1 sMin=20 sMax=30".into(),
            "G0 X20 Y10".into(),
        ];
        let (cx, cy, r) = (10.0, 10.0, 10.0);
        let n = 64;
        for i in 0..=n {
            let t = std::f64::consts::TAU * (i as f64) / (n as f64);
            let x = cx + r * t.cos();
            let y = cy + r * t.sin();
            lines.push(format!("G1 X{x:.5} Y{y:.5} S30 F6000"));
        }
        let layers = canvas_layers_from_gcode(&lines).expect("parse");
        assert!(
            matches!(layers[0].geom[0], CanvasGeom::Circle { .. }),
            "expected Circle fit, got {:?}",
            layers[0].geom[0]
        );
        let bytes = build_save_out_from_gcode(&lines, "CIR").expect("emit");
        let f = topwisdom::decode(&bytes).expect("decode");
        let path0 = first_path_offset(&f.body).expect("path");
        let end = f.body.len() - BODY_SECTION_END.len();
        let ops = decode_path_ops(&f.body[path0..end]).expect("ops");
        let n_a1 = ops
            .iter()
            .filter(|o| matches!(o, PathOp::RelXy { flag20: true, .. }))
            .count();
        assert_eq!(n_a1, circle_steps_mm(r) as usize);
        let (name, w, h) = inspect_out_file(&bytes).expect("inspect");
        assert_eq!(name, "CIR");
        assert!((w - 20.0).abs() < 0.05, "w={w}");
        assert!((h - 20.0).abs() < 0.05, "h={h}");
    }

    #[test]
    fn circle_steps_keep_sagitta_within_curve_tolerance() {
        assert_eq!(CURVE_TOLERANCE_MM, 0.050);
        for r_mm in [0.5, 10.0, 36.306, 100.0] {
            let n = circle_steps_mm(r_mm);
            assert!(n >= 3, "r={r_mm} steps={n}");
            let half = std::f64::consts::PI / (n as f64);
            let sagitta = r_mm * (1.0 - half.cos());
            assert!(
                sagitta <= CURVE_TOLERANCE_MM + 1e-9,
                "r={r_mm} steps={n} sagitta={sagitta}"
            );
            if n > 3 {
                let coarser = r_mm * (1.0 - (std::f64::consts::PI / ((n - 1) as f64)).cos());
                assert!(
                    coarser > CURVE_TOLERANCE_MM - 1e-9,
                    "r={r_mm} steps={n} not minimal, coarser={coarser}"
                );
            }
        }
    }

    #[test]
    fn canvas_circle_triangle_placement_matches_tzoutput_extents() {
        // Same placement as vendor: circle at (r,r), triangle below → ±72.612×±128.791.
        let r = 36.306;
        let layers = [
            CanvasLayer {
                header: path_layer_header_at(1, 0, false, cut_params_from_layer_smin_smax(20.0, 30.0, 6000.0)),
                geom: vec![CanvasGeom::Circle {
                    cx_mm: r,
                    cy_mm: r,
                    r_mm: r,
                    steps: circle_steps_mm(r),
                    flag20: true,
                }],
            hatch_pitch_mm: None,
        },
            CanvasLayer {
                header: path_layer_header_at(3, 1, true, engrave_params_from_layer_smin_smax(0.0, 20.0, 18000.0)),
                geom: vec![
                    CanvasGeom::Polyline {
                        pts_mm: vec![
                            (36.306, 72.612),
                            (72.612, 128.791),
                            (0.0, 128.791),
                            (36.306, 72.612),
                        ],
                        flag20: false,
                    },
                    // Sparse sample — expand_engrave_closed_hatch replaces with dense fill.
                    CanvasGeom::Hatch {
                        segs_mm: vec![((10.0, 90.0), (60.0, 90.0))],
                    },
                ],
            hatch_pitch_mm: None,
        },
        ];
        let bytes = build_job_out_from_canvas("TZ", &layers).expect("emit");
        let (_n, w, h) = inspect_out_file(&bytes).expect("inspect");
        assert!((w - 72.612).abs() < 0.02, "w={w}");
        assert!((h - 128.791).abs() < 0.02, "h={h}");
        let f = topwisdom::decode(&bytes).expect("decode");
        let path0 = first_path_offset(&f.body).expect("path0");
        let layer_b_at = f.body[path0..]
            .windows(2)
            .position(|w| w == [op::MARKER, 0x02])
            .map(|i| path0 + i)
            .expect("e2");
        let circle = decode_path_ops(&f.body[path0..layer_b_at]).expect("circle");
        let n_a1 = circle
            .iter()
            .filter(|o| matches!(o, PathOp::RelXy { flag20: true, .. }))
            .count();
        assert_eq!(n_a1, circle_steps_mm(r) as usize);
        // Layer B polyline here is explicit flag20=false (81). G-code Save defaults to a1.
        let path1 = layer_b_at + 80;
        let end = f.body.len() - BODY_SECTION_END.len();
        let layer_b = decode_path_ops(&f.body[path1..end]).expect("B");
        assert!(layer_b
            .iter()
            .any(|o| matches!(o, PathOp::RelXy { flag20: false, .. })));
        let n_a0 = layer_b
            .iter()
            .filter(|o| matches!(o, PathOp::PairA0 { .. }))
            .count();
        // Full triangle @ 0.050 mm → ~1124 a0 (TzOutput vendor ~870 on smaller hatch band).
        assert!(
            n_a0 >= 800,
            "Engrave closed-shape hatch density too low: a0={n_a0}"
        );
        // First-layer e0 11 locked to panel LCD zeros + AutoLaser c5 pad.
        let e0 = f.body.windows(2).position(|w| w == [0xE0, 0x11]).unwrap();
        assert_eq!(&f.body[e0 + 2..e0 + 10], &[0u8; 8]);
        assert_eq!(&f.header[0x1d..0x20], &[0xc5, 0x00, 0x00]);
    }

    #[test]
    fn engrave_closed_triangle_hatch_pitch_matches_autolaser_050() {
        let tri = [
            (36.306, 72.612),
            (72.612, 128.791),
            (0.0, 128.791),
            (36.306, 72.612),
        ];
        let segs = polygon_hatch_segs_mm(&tri, ENGRAVE_HATCH_PITCH_MM);
        assert!(segs.len() >= 800, "segs={}", segs.len());
        assert!(segs.iter().all(|&(a, b)| (a.1 - b.1).abs() < 1e-9));
        assert!(segs.iter().all(|&(a, b)| a.0 <= b.0));
        let ys: Vec<i64> = segs
            .iter()
            .map(|&(a, _)| mm_to_units(a.1))
            .collect();
        assert!(ys.windows(2).all(|w| w[1] - w[0] == 50), "50 µm pitch");

        let mut layers = [CanvasLayer {
            header: path_layer_header_at(
                3,
                0,
                true,
                engrave_params_from_layer_smin_smax(0.0, 20.0, 18000.0),
            ),
            geom: vec![CanvasGeom::Polyline {
                pts_mm: tri.to_vec(),
                flag20: false,
            }],
            hatch_pitch_mm: None,
        }];
        expand_engrave_closed_hatch(&mut layers);
        match &layers[0].geom[..] {
            [CanvasGeom::Polyline { .. }, CanvasGeom::Hatch { segs_mm }] => {
                assert_eq!(segs_mm.len(), segs.len());
            }
            other => panic!("expected outline+hatch, got {other:?}"),
        }
    }

    #[test]
    fn panel_lcd_save_locks_a1_e0_zeros_and_c5_pad() {
        let layers = [CanvasLayer {
            header: path_layer_header_at(11, 0, false, panel_lcd_cut_params()),
            geom: vec![CanvasGeom::Circle {
                cx_mm: 36.306,
                cy_mm: 36.306,
                r_mm: 36.306,
                steps: circle_steps_mm(36.306),
                flag20: true,
            }],
            hatch_pitch_mm: None,
        }];
        let bytes = build_job_out_from_canvas("KIZAMU", &layers).expect("emit");
        let f = topwisdom::decode(&bytes).expect("decode");
        assert_eq!(&f.header[0x1d..0x20], &[0xc5, 0x00, 0x00]);
        let e0 = f.body.windows(2).position(|w| w == [0xE0, 0x11]).unwrap();
        assert_eq!(&f.body[e0 + 2..e0 + 10], &[0u8; 8], "e0 11 LCD zeros");
        let path0 = first_path_offset(&f.body).unwrap();
        let end = f.body.len() - BODY_SECTION_END.len();
        let ops = decode_path_ops(&f.body[path0..end]).unwrap();
        let n_a1 = ops
            .iter()
            .filter(|o| matches!(o, PathOp::RelXy { flag20: true, .. }))
            .count();
        assert_eq!(n_a1, circle_steps_mm(36.306) as usize);
    }

    #[test]
    fn kb_save_engrave_100x50_matches_vendor_path_and_dual_c5() {
        // Engrave: 300 mm/s, X uni, 0.050 mm, 20–40 %. Same segs as vendor file.
        let mut lines = vec![
            ";KB_OUT=ENGRAVE".into(),
            ";KB_TW_LAYER=8 sub=-1 sMin=20 sMax=40".into(),
        ];
        let mut y = 0.0;
        while y <= 50.0 + 1e-9 {
            lines.push(format!("G0 X0 Y{y:.3}"));
            lines.push(format!("G1 X100 Y{y:.3} S40 F18000"));
            y += 0.05;
        }
        let bytes = build_save_out_from_gcode(&lines, "ENGRAVE").expect("emit");
        let f = topwisdom::decode(&bytes).expect("decode");
        assert!(f.body.windows(3).any(|w| w == [0xCD, 0x01, 0x02]));
        let (c5, c0) = walk_c5_c0(&f.body);
        assert!(c5.iter().any(|&(s, v)| s == 2 && v == 300_000), "{c5:?}");
        assert!(c5.iter().any(|&(s, v)| s == 4 && v == 300_000), "{c5:?}");
        // 20%/40% — vendor 3276/6553; our rounder is ±1 LSB on 20%.
        let pmin = c0.iter().find(|&&(id, _)| id == 1).map(|c| c.1).unwrap();
        let pmax = c0.iter().find(|&&(id, _)| id == 2).map(|c| c.1).unwrap();
        assert!((pmin - 3276).abs() <= 1, "pmin={pmin}");
        assert!((pmax - 6553).abs() <= 1, "pmax={pmax}");

        let path0 = first_path_offset(&f.body).expect("path");
        let end = f.body.len() - BODY_SECTION_END.len();
        let ops = decode_path_ops(&f.body[path0..end]).expect("ops");
        let Some(raw) = rect_fixture("base-rectnagle-engrave.out") else { return }; 
        let vendor = topwisdom::decode(&raw).unwrap();
        let v0 = first_path_offset(&vendor.body).unwrap();
        let vend = vendor.body.len() - BODY_SECTION_END.len();
        let vops = decode_path_ops(&vendor.body[v0..vend]).expect("vops");
        assert_eq!(ops, vops, "Engrave Save path ops must match vendor hatch");
        assert_eq!(&f.body[path0..end], &vendor.body[v0..vend]);
    }

    #[test]
    fn kb_save_100x50_rect_matches_vendor_c5_c0_and_a0_path() {
        let lines = [
            ";KB_OUT=RECT100",
            ";KB_TW_LAYER=0 sub=-1 sMin=30 sMax=50",
            "G0 X0 Y0",
            "G1 X0 Y50 S50 F3000",
            "G1 X100 Y50 S50 F3000",
            "G1 X100 Y0 S50 F3000",
            "G1 X0 Y0 S50 F3000",
        ]
        .map(str::to_string);
        let bytes = build_save_out_from_gcode(&lines, "RECT100").expect("emit");
        let f = topwisdom::decode(&bytes).expect("decode");
        let (c5, c0) = walk_c5_c0(&f.body);
        assert!(c5.iter().any(|&(s, v)| s == 2 && v == 50_000), "{c5:?}");
        assert!(
            c5.iter()
                .any(|&(s, v)| s == 4 && v == VENDOR_CUT_FEED_SUB4),
            "{c5:?}"
        );
        assert_eq!(
            c0.iter().find(|&&(id, _)| id == 1).map(|c| c.1),
            Some(per_mille_to_14bit(300) as i64)
        );
        assert_eq!(
            c0.iter().find(|&&(id, _)| id == 2).map(|c| c.1),
            Some(per_mille_to_14bit(500) as i64)
        );
        let path0 = first_path_offset(&f.body).expect("path");
        let end = f.body.len() - BODY_SECTION_END.len();
        let ops = decode_path_ops(&f.body[path0..end]).expect("ops");
        assert_eq!(
            ops,
            vec![
                PathOp::AbsXy { x: 0, y: 0 },
                PathOp::RelX {
                    dx: 0,
                    flag20: false
                },
                PathOp::PairA0 { a: 0, b: 50_000 },
                PathOp::PairA0 {
                    a: 100_000,
                    b: 50_000
                },
                PathOp::PairA0 { a: 100_000, b: 0 },
                PathOp::PairA0 { a: 0, b: 0 },
            ]
        );
        let Some(raw) = rect_fixture("base-rectnagle-100x50-50-50cutspeed-50maxpw.out") else { return }; 
        let vendor = topwisdom::decode(&raw).unwrap();
        let v0 = first_path_offset(&vendor.body).unwrap();
        let vend = vendor.body.len() - BODY_SECTION_END.len();
        assert_eq!(&f.body[path0..end], &vendor.body[v0..vend]);
    }

    #[test]
    fn kzb1_layer_comment_also_splits() {
        let lines = [
            "; KZB1 layer 0 sub -1",
            "G0 X0 Y0",
            "G1 X4 Y0 S10 F800",
            "; KZB1 layer 1 sub -1",
            "G0 X0 Y5",
            "G1 X4 Y5 S20 F800",
        ]
        .map(str::to_string);
        let layers = canvas_layers_from_gcode(&lines).expect("kzb1");
        assert_eq!(layers.len(), 2);
    }
}
