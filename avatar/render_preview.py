# mascot.blend を開いて、正面・斜め・表情の絵を出す（確認用）
import bpy, math, sys, os
from mathutils import Matrix, Vector
OUT = sys.argv[sys.argv.index("--") + 1]
sc = bpy.context.scene
for e in ("BLENDER_EEVEE", "BLENDER_EEVEE_NEXT"):
    try: sc.render.engine = e; break
    except TypeError: pass
sc.render.resolution_x, sc.render.resolution_y = 600, 720
sc.render.film_transparent = False
w = sc.world or bpy.data.worlds.new("W"); sc.world = w
w.use_nodes = True
bg = next(n for n in w.node_tree.nodes if n.type == "BACKGROUND")
bg.inputs[0].default_value = (0.93, 0.93, 0.96, 1); bg.inputs[1].default_value = 0.6
sc.view_settings.view_transform = "Standard"
arm = bpy.data.objects["Armature"]; body = bpy.data.objects["Mascot"]
# 腕をおろす（T ポーズのままだと不自然なので、確認用に）
for name, ang in (("upper_arm.L", 62), ("upper_arm.R", -62)):
    pb = arm.pose.bones[name]; M = pb.matrix.copy(); h = M.translation.copy()
    pb.matrix = Matrix.Translation(h) @ Matrix.Rotation(math.radians(ang), 4, "Y") @ Matrix.Translation(-h) @ M
bpy.context.view_layer.update()
def light(name, loc, energy, size):
    d = bpy.data.lights.new(name, "AREA"); d.energy = energy; d.size = size
    o = bpy.data.objects.new(name, d); sc.collection.objects.link(o); o.location = loc
    o.rotation_euler = (Vector((0, 0, 0.55)) - Vector(loc)).to_track_quat("-Z", "Y").to_euler()
light("key", (-1.2, -2.0, 1.6), 45, 2.5); light("fill", (1.5, -1.5, 0.8), 20, 2.5); light("rim", (0.5, 1.8, 1.6), 30, 2)
cam = bpy.data.objects.new("cam", bpy.data.cameras.new("cam")); sc.collection.objects.link(cam); sc.camera = cam
cam.data.type = "ORTHO"; cam.data.ortho_scale = 1.42
def shot(fname, yaw, keys):
    r = 3.0; a = math.radians(yaw)
    cam.location = (r * math.sin(a), -r * math.cos(a), 0.6)
    cam.rotation_euler = (Vector((0, 0, 0.6)) - cam.location).to_track_quat("-Z", "Y").to_euler()
    for k in body.data.shape_keys.key_blocks: k.value = keys.get(k.name, 0.0)
    sc.render.filepath = os.path.join(OUT, fname); bpy.ops.render.render(write_still=True)
shot("p1_front.png", 0, {})
shot("p2_side.png", 35, {})
shot("p3_talk.png", 0, {"happy": 1.0, "aa": 1.0})
shot("p4_blink.png", 0, {"happy": 1.0})
