# Local MinIO for the chatbot simulator (compose profile `chatbot-sim`).
#
# Built from source because the official images are not pullable any more
# (as of 2026-12-10: docker.io minio/minio answers "repository does not
# exist", quay.io/minio/minio and quay.io/minio/mc answer 401). The release is
# pinned so every developer gets the same server. Buckets are created by
# `pnpm seed:chatbot-sim` (scripts/chatbot-sim/minio-buckets.cjs), so no `mc`.
ARG MINIO_RELEASE=RELEASE.2025-10-15T17-29-55Z

FROM golang:1.24.8-alpine3.22 AS build
ARG MINIO_RELEASE
ENV CGO_ENABLED=0
RUN go install github.com/minio/minio@${MINIO_RELEASE}

FROM alpine:3.22.2
COPY --from=build /go/bin/minio /usr/local/bin/minio
EXPOSE 9000 9001
ENTRYPOINT ["/usr/local/bin/minio"]
