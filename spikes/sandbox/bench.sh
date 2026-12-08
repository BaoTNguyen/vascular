set -e
cd "$1"
rm -rf target
s=$(date +%s%N); cargo build --tests --offline --locked -q; b=$(( ($(date +%s%N)-s)/1000000 ))
s=$(date +%s%N); cargo test --offline --locked -q >/dev/null 2>&1; t=$(( ($(date +%s%N)-s)/1000000 ))
echo "build_ms=$b test_ms=$t"
