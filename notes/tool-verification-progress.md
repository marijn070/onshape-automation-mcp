# onshape-automation-mcp — tool verification progress

Server: `http://127.0.0.1:8471` (67 tools) · Doc: Hole Test Block (`ff197a0e57d4c2f3f85dc1cb`), Part Studio 1 (`45766cdf7b38eabe877de582`) · Buckets: **verified / broken / unverified** · Basic happy path only.

## Verified

Read-only: `list_documents`, `get_document`, `list_workspaces`, `find_part_studios`, `get_unit_info`, `get_features`, `get_parts`, `get_body_details`, `get_bounding_box`, `get_variables`, `take_screenshot`

Session / documents: `start_session`, `open_document`, `create_document`, `create_part_studio`, `select_element`

Sketch: `create_sketch_line`, `create_sketch_rectangle`, `create_sketch_circle`, `create_sketch_arc`, `create_sketch_dimension`, `create_sketch_constraint`, `create_sketch_delete_entity`, `create_sketch_fillet`, `create_sketch_chamfer`, `create_sketch_mirror`, `start_sketch_linear_pattern`, `apply_sketch_linear_pattern`, `start_sketch_circular_pattern`, `apply_sketch_circular_pattern`, `open_sketch`, `close_sketch`, `delete_feature`, `create_linear_pattern`, `create_circular_pattern`, `create_revolve`

Variables: `create_variable_studio`, `set_variable`

Body: `create_shell`, `create_extrude`, `create_hole`, `create_mirror`, `create_boolean`, `create_chamfer`, `create_fillet`, `edit_fillet`, `create_sheet_metal_base_feature`, `create_sheet_metal_flange`, `create_sheet_metal_face_flange`, `create_thicken`, `create_plane`, `create_rib`, `create_loft`

## Broken

`create_move_face`, `create_enclose`, `create_wrap`, `create_split`, `create_cap`, `create_replace_face`, `create_transform`, `create_body_draft`, `create_draft`, `create_sheet_metal_thickness_change`, `create_sweep`, `create_face_blend`, `create_modify_fillet`, `create_sheet_metal_fold`

## Unverified

(none)
