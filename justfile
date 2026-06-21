set shell := ["bash", "-cu"]

pi_extensions_dir := env_var_or_default("PI_EXTENSIONS_DIR", "/Users/guillem/.pi/agent/extensions")

copy-to-pi:
	mkdir -p "{{pi_extensions_dir}}"
	install -m 0644 guided-apply.ts "{{pi_extensions_dir}}/guided-apply.ts"
