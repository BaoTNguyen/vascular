import json, sys
from jsonschema import Draft202012Validator
schema = json.load(open("ref/acp-v1.json"))
defs = schema.get("$defs") or schema["definitions"]
key = "$defs" if "$defs" in schema else "definitions"
validator = Draft202012Validator({key: defs, "$ref": f"#/{key}/SessionUpdate"})
bad = 0
for f in sys.argv[1:]:
    for line in open(f):
        e = json.loads(line)
        if e["kind"] != "update":
            continue
        errs = list(validator.iter_errors(e["update"]))
        if errs:
            bad += 1
            print(f, e["seq"], errs[0].message[:200])
print("invalid updates:", bad)
sys.exit(1 if bad else 0)
