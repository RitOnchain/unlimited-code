# Unlimited Code in a container: the native self-host server and the built page.
# The Rattle build makes one static x86-64 Linux executable with no libc, so the image
# holds that file and the page, and nothing else. It has no shell and no provider proxy
# (see docs/BRIDGE_API.md); run `node tools/bridge.mjs` instead when you need those.
#
#   (cd web && npm ci && npm run build)                       # the page, into web/dist
#   bazel build //crates/server:unlimited_code                # the server, on x86-64 Linux
#   mkdir -p build && rm -rf build/ui
#   cp -L bazel-bin/crates/server/unlimited_code build/unlimited-code
#   cp -R web/dist build/ui
#   docker build -t unlimited-code .
#   docker run --rm -p 127.0.0.1:8787:8787 --user "$(id -u):$(id -g)" -v "$PWD":/work unlimited-code
#
# The server prints the address to open, with its token: http://localhost:8787/#token=...
# Keep the same port on both sides of -p: the server only answers requests whose Host
# header names its own port. Pass -e UC_TOKEN=... to choose the token yourself.
# The page is in /ui, outside the project in /work, so the project cannot change it.
FROM scratch
COPY build/unlimited-code /unlimited-code
COPY build/ui /ui
ENV UC_UI=/ui UC_ROOT=/work UC_HOST=0.0.0.0 UC_PORT=8787
WORKDIR /work
EXPOSE 8787
ENTRYPOINT ["/unlimited-code"]
