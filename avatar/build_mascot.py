# 相棒マスコットを丸い部品から組み、VRM 1.0 で書き出す。
# 使い方: blender -b --factory-startup --addons bl_ext.blender_org.vrm --python build_mascot.py -- <出力フォルダ>
# 正面は Blender の -Y。キャラの左手は +X。単位はメートル。
import bpy, bmesh, math, sys, os
from mathutils import Vector

OUT = sys.argv[sys.argv.index("--") + 1] if "--" in sys.argv else os.path.dirname(__file__)
os.makedirs(OUT, exist_ok=True)

# ---- 形の数字（ここを触ると見た目が変わる）----
BC = 0.55                          # 体の中心の高さ
BODY = (0.36, 0.33, 0.44)          # 体（頭と体がひとつのかたまり）
FACE_C, FACE = (0, -0.285, 0.66), (0.235, 0.075, 0.185)   # 顔の窓
EYE_X, EYE_Z, EYE_R = 0.095, 0.665, 0.026
BLUSH_X, BLUSH_Z = 0.155, 0.615
MOUTH_Z = 0.592
COLORS = {
    "body":  (0.74, 0.70, 0.96, 1),   # うすいラベンダー
    "face":  (1.00, 0.95, 0.88, 1),   # クリーム
    "eye":   (0.04, 0.04, 0.06, 1),
    "mouth": (0.42, 0.10, 0.16, 1),
    "blush": (1.00, 0.58, 0.64, 1),
    "ball":  (1.00, 0.82, 0.30, 1),   # 触角の先
    "foot":  (0.62, 0.57, 0.88, 1),
}

for o in list(bpy.data.objects): bpy.data.objects.remove(o)

def mat(name):
    m = bpy.data.materials.get(name)
    if m: return m
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    # 日本語 UI だとノード名が訳されるので、種類と識別子で探す
    p = next(n for n in m.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    sock = {i.identifier: i for i in p.inputs}
    sock["Base Color"].default_value = COLORS[name]
    sock["Roughness"].default_value = 0.55 if name != "eye" else 0.2
    m.diffuse_color = COLORS[name]
    return m

parts = []  # (object, part name, bone hint)

def ellipsoid(name, center, scale, material, bone, segs=48, rings=32):
    bpy.ops.mesh.primitive_uv_sphere_add(segments=segs, ring_count=rings, radius=1, location=center)
    o = bpy.context.object
    o.name = name
    o.scale = scale
    bpy.ops.object.transform_apply(scale=True)
    bpy.ops.object.shade_smooth()
    o.data.materials.append(mat(material))
    parts.append((o, name, bone))
    return o

def on_face(x, z, lift=0.0):
    """顔の窓の表面にのる y を返す。"""
    cx, cy, cz = FACE_C; ax, ay, az = FACE
    t = 1 - (x / ax) ** 2 - ((z - cz) / az) ** 2
    return cy - ay * math.sqrt(max(t, 0)) - lift

def capsule(name, a, b, r, material, bone):
    a, b = Vector(a), Vector(b)
    d = b - a
    bpy.ops.mesh.primitive_cylinder_add(vertices=32, radius=r, depth=d.length, location=(a + b) / 2)
    o = bpy.context.object
    o.rotation_mode = "QUATERNION"
    o.rotation_quaternion = d.to_track_quat("Z", "Y")
    bpy.ops.object.transform_apply(rotation=True)
    bpy.ops.object.shade_smooth()
    o.data.materials.append(mat(material))
    o.name = name
    parts.append((o, name, bone))
    for i, p in enumerate((a, b)):
        ellipsoid(f"{name}_cap{i}", p, (r, r, r), material, bone, 24, 16)
    return o

# ---- 部品 ----
ellipsoid("body", (0, 0, BC), BODY, "body", "trunk")
ellipsoid("face", FACE_C, FACE, "face", "head")
for s in (1, -1):
    side = "L" if s > 0 else "R"
    ellipsoid(f"eye_{side}", (s * EYE_X, on_face(s * EYE_X, EYE_Z, 0.004), EYE_Z), (EYE_R * 0.85, EYE_R * 0.45, EYE_R), "eye", "head", 24, 16)
    ellipsoid(f"blush_{side}", (s * BLUSH_X, on_face(s * BLUSH_X, BLUSH_Z, -0.002), BLUSH_Z), (0.034, 0.01, 0.02), "blush", "head", 24, 12)
    # 腕（T ポーズ）：短いミトン
    capsule(f"arm_{side}", (s * 0.26, 0, 0.50), (s * 0.44, 0, 0.50), 0.07, "body", f"arm_{side}")
    ellipsoid(f"hand_{side}", (s * 0.48, -0.005, 0.50), (0.085, 0.075, 0.08), "body", f"arm_{side}")
    # 足：体の下からちょこんと出る
    ellipsoid(f"foot_{side}", (s * 0.12, -0.04, 0.085), (0.085, 0.12, 0.06), "foot", f"leg_{side}")
ellipsoid("mouth", (0, on_face(0, MOUTH_Z, 0.003), MOUTH_Z), (0.028, 0.012, 0.016), "mouth", "head", 24, 16)
# 触角：頭のてっぺんから少し傾けて
top = Vector((0.0, 0.02, BC + BODY[2] - 0.02))
tip = top + Vector((0.05, 0.0, 0.15))
capsule("antenna", top, tip, 0.012, "body", "head")
ellipsoid("ball", tip + Vector((0.008, 0, 0.03)), (0.045, 0.045, 0.045), "ball", "head")

# 部品ごとの中心を覚えておく（表情の変形に使う）
centers = {name: sum((o.matrix_world @ v.co for v in o.data.vertices), Vector()) / len(o.data.vertices) for o, name, _ in parts}

# 各部品に「どの部品か」の頂点グループを付けてから 1 つにまとめる
for o, name, bone in parts:
    g = o.vertex_groups.new(name=f"part:{name}")
    g.add(range(len(o.data.vertices)), 1.0, "REPLACE")
    h = o.vertex_groups.get(f"hint:{bone}") or o.vertex_groups.new(name=f"hint:{bone}")
    h.add(range(len(o.data.vertices)), 1.0, "REPLACE")
bpy.ops.object.select_all(action="DESELECT")
for o, _, _ in parts: o.select_set(True)
body = bpy.data.objects["body"]
bpy.context.view_layer.objects.active = body
bpy.ops.object.join()
body.name = "Mascot"
body.data.name = "Mascot"

# ---- 骨組み（VRM の人型）----
bpy.ops.object.armature_add(enter_editmode=True, location=(0, 0, 0))
arm = bpy.context.object
arm.name = "Armature"
eb = arm.data.edit_bones
eb.remove(eb[0])
BONES = {
    "hips":  ((0, 0, 0.22), (0, 0, 0.32), None),
    "spine": ((0, 0, 0.32), (0, 0, 0.42), "hips"),
    "chest": ((0, 0, 0.42), (0, 0, 0.50), "spine"),
    "neck":  ((0, 0, 0.50), (0, 0, 0.55), "chest"),
    "head":  ((0, 0, 0.55), (0, 0, 0.98), "neck"),
}
for s, side in ((1, "L"), (-1, "R")):
    BONES[f"upper_arm.{side}"] = ((s * 0.24, 0, 0.50), (s * 0.35, 0, 0.50), "chest")
    BONES[f"lower_arm.{side}"] = ((s * 0.35, 0, 0.50), (s * 0.44, 0, 0.50), f"upper_arm.{side}")
    BONES[f"hand.{side}"]      = ((s * 0.44, 0, 0.50), (s * 0.54, 0, 0.50), f"lower_arm.{side}")
    BONES[f"upper_leg.{side}"] = ((s * 0.12, 0, 0.22), (s * 0.12, 0, 0.14), "hips")
    BONES[f"lower_leg.{side}"] = ((s * 0.12, 0, 0.14), (s * 0.12, 0, 0.09), f"upper_leg.{side}")
    BONES[f"foot.{side}"]      = ((s * 0.12, 0, 0.09), (s * 0.12, -0.12, 0.06), f"lower_leg.{side}")
for n, (h, t, p) in BONES.items():
    b = eb.new(n); b.head, b.tail = h, t
for n, (h, t, p) in BONES.items():
    if p: eb[n].parent = eb[p]; eb[n].use_connect = Vector(eb[p].tail) == Vector(h)
bpy.ops.object.mode_set(mode="OBJECT")

# ---- 重み：部品ごとに動かす骨を決め、近い骨ほど強く ----
def seg_dist(p, a, b):
    a, b = Vector(a), Vector(b); ab = b - a
    t = max(0, min(1, (p - a).dot(ab) / ab.length_squared))
    return (p - (a + ab * t)).length
CANDIDATES = {
    "trunk": ["hips", "spine", "chest", "neck", "head"],
    "head": ["head"],
    "arm_L": ["upper_arm.L", "lower_arm.L", "hand.L"], "arm_R": ["upper_arm.R", "lower_arm.R", "hand.R"],
    "leg_L": ["lower_leg.L", "foot.L"], "leg_R": ["lower_leg.R", "foot.R"],
}
groups = {n: body.vertex_groups.new(name=n) for n in BONES}
hint_idx = {g.index: g.name[5:] for g in body.vertex_groups if g.name.startswith("hint:")}
for v in body.data.vertices:
    hint = next(hint_idx[g.group] for g in v.groups if g.group in hint_idx)
    cands = CANDIDATES[hint]
    p = v.co
    if hint == "trunk":
        # 体の上半分は頭と一緒に動く（首のないかたまり）
        if p.z > 0.60: cands = ["head"]
    w = {n: 1 / (seg_dist(p, BONES[n][0], BONES[n][1]) + 0.01) ** 4 for n in cands}
    tot = sum(w.values())
    for n, x in sorted(w.items(), key=lambda kv: -kv[1])[:2]:
        groups[n].add([v.index], x / tot, "REPLACE")
mod = body.modifiers.new("Armature", "ARMATURE"); mod.object = arm
body.parent = arm

# ---- 表情（形の鍵）：口のあいうえお・まばたき・にっこり ----
body.shape_key_add(name="Basis")
part_idx = {g.index: g.name[5:] for g in body.vertex_groups if g.name.startswith("part:")}
def part_of(v): return next(part_idx[g.group] for g in v.groups if g.group in part_idx)
vparts = [part_of(v) for v in body.data.vertices]
def shape(name, edits):
    k = body.shape_key_add(name=name, from_mix=False)
    for i, v in enumerate(body.data.vertices):
        f = edits.get(vparts[i])
        if f: k.data[i].co = f(v.co.copy(), centers[vparts[i]])
def sc(sx, sz, dz=0.0):
    return lambda co, c: Vector((c.x + (co.x - c.x) * sx, co.y, c.z + (co.z - c.z) * sz + dz))
for n, (sx, sz) in {"aa": (1.15, 2.4), "ih": (1.5, 0.7), "ou": (0.6, 1.5), "ee": (1.4, 1.2), "oh": (0.95, 2.0)}.items():
    shape(n, {"mouth": sc(sx, sz, -0.004 * (sz - 1))})
shape("blink", {"eye_L": sc(1.1, 0.12), "eye_R": sc(1.1, 0.12)})
def arch(sx, sz, lift):
    """目を細くつぶして、真ん中を持ち上げた山形（^）にする。"""
    rx = EYE_R * 0.85 * sx
    def f(co, c):
        dx = co.x - c.x
        z = c.z + (co.z - c.z) * sz + lift * (1 - min(1, (dx / rx) ** 2))
        return Vector((c.x + dx * sx, co.y, z))
    return f
shape("happy", {"eye_L": arch(1.25, 0.22, 0.012), "eye_R": arch(1.25, 0.22, 0.012), "mouth": sc(1.3, 1.6)})
shape("sad", {"eye_L": sc(0.9, 0.7, -0.004), "eye_R": sc(0.9, 0.7, -0.004), "mouth": sc(0.7, 0.6)})
shape("surprised", {"eye_L": sc(1.2, 1.25), "eye_R": sc(1.2, 1.25), "mouth": sc(0.9, 2.6)})

# 作業用の頂点グループは消す
for g in [g for g in body.vertex_groups if g.name.startswith(("part:", "hint:"))]:
    body.vertex_groups.remove(g)

# ---- VRM の設定 ----
ext = arm.data.vrm_addon_extension
ext.spec_version = "1.0"
hb = ext.vrm1.humanoid.human_bones
MAP = {"hips": "hips", "spine": "spine", "chest": "chest", "neck": "neck", "head": "head"}
for side, lr in (("L", "left"), ("R", "right")):
    for part, key in (("upper_arm", "upper_arm"), ("lower_arm", "lower_arm"), ("hand", "hand"),
                      ("upper_leg", "upper_leg"), ("lower_leg", "lower_leg"), ("foot", "foot")):
        MAP[f"{part}.{side}"] = f"{lr}_{key}"
for bone, key in MAP.items():
    getattr(hb, key).node.bone_name = bone
meta = ext.vrm1.meta
meta.vrm_name = "Companion mascot (sample)"
meta.authors.clear(); meta.authors.add().value = "companion-base"
meta.version = "0.1"
preset = ext.vrm1.expressions.preset
for key, sk in {"aa": "aa", "ih": "ih", "ou": "ou", "ee": "ee", "oh": "oh",
                "blink": "blink", "happy": "happy", "sad": "sad", "surprised": "surprised"}.items():
    e = getattr(preset, key)
    b = e.morph_target_binds.add()
    b.node.mesh_object_name = body.name
    b.index = sk
    b.weight = 1.0

bpy.ops.wm.save_as_mainfile(filepath=os.path.join(OUT, "mascot.blend"))
res = bpy.ops.export_scene.vrm(filepath=os.path.join(OUT, "mascot.vrm"), armature_object_name=arm.name, ignore_warning=True)
print("EXPORT", res, os.path.getsize(os.path.join(OUT, "mascot.vrm")))
