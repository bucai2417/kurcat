"""Neutralize legacy cheek targets/tracks in the isolated authoring file only.
Run before export_naiwa.py and finalize_naiwa.py in a background Blender process.
"""
import bpy
from pathlib import Path

root = Path(__file__).resolve().parents[2]
target = root / 'art/naiwa/naiwa.blend'
assert bpy.app.background, 'Use a separate background Blender process'
assert Path(bpy.data.filepath).resolve() == target.resolve(), 'Open the isolated Naiwa file first'
scene = bpy.data.scenes['DIYCat_Naiwa_Studio']
assert len(bpy.data.scenes) == 1, 'Only the isolated Naiwa scene may be edited'
body = scene.objects['Naiwa_Surface']
keys = body.data.shape_keys
names = ('CheekPuff.L', 'CheekPuff.R')
for name in names:
    key = keys.key_blocks[name]
    for vertex, basis in zip(key.data, keys.reference_key.data):
        vertex.co = basis.co
    key.value = 0

paths = {keys.key_blocks[name].path_from_id('value') for name in names}
changed = 0
for action in bpy.data.actions:
    for layer in action.layers:
        for strip in layer.strips:
            for bag in strip.channelbags:
                for curve in bag.fcurves:
                    if curve.data_path not in paths:
                        continue
                    for modifier in list(curve.modifiers):
                        curve.modifiers.remove(modifier)
                    for point in curve.keyframe_points:
                        point.co.y = point.handle_left.y = point.handle_right.y = 0
                    curve.update()
                    changed += 1
assert changed > 0, 'Expected authored cheek curves'
scene.frame_set(0)
bpy.context.view_layer.update()
for name in names:
    assert keys.key_blocks[name].value == 0
    assert all((v.co - b.co).length < 1e-8 for v, b in zip(keys.key_blocks[name].data, keys.reference_key.data))
print('Neutralized cheek geometry and', changed, 'animation curves; legacy target names preserved')
