// Chatbot simulator › creates the local MinIO buckets (idempotent). Run by
// seed.cjs in a child process with NODE_EXTRA_CA_CERTS pointing at the
// self-signed cert of the compose profile, so the TLS check stays on.
//
//   NODE_EXTRA_CA_CERTS=.tmp/chatbot-sim/minio-certs/public.crt \
//     node scripts/chatbot-sim/minio-buckets.cjs [port]
//
// Refuses any endpoint that is not this machine.
'use strict';

const {
  S3Client,
  CreateBucketCommand,
  HeadBucketCommand,
  PutBucketPolicyCommand,
} = require('@aws-sdk/client-s3');
const { MINIO, isLocalEndpoint } = require('./config.cjs');

/** Anonymous read of the public (catalog images) bucket only. */
function publicReadPolicy(bucket) {
  return JSON.stringify({
    Version: '2012-10-17',
    Statement: [
      {
        Effect: 'Allow',
        Principal: { AWS: ['*'] },
        Action: ['s3:GetObject'],
        Resource: [`arn:aws:s3:::${bucket}/*`],
      },
    ],
  });
}

async function main() {
  const port = Number(process.argv[2] || MINIO.port);
  const endpoint = `https://localhost:${port}`;
  if (!isLocalEndpoint(endpoint)) throw new Error('refusing a remote endpoint');
  const s3 = new S3Client({
    endpoint,
    region: MINIO.region,
    forcePathStyle: true,
    credentials: {
      accessKeyId: MINIO.accessKey,
      secretAccessKey: MINIO.secretKey,
    },
  });
  const result = {};
  for (const bucket of [
    MINIO.publicBucket,
    MINIO.receiptsBucket,
    MINIO.privateBucket,
  ]) {
    try {
      await s3.send(new HeadBucketCommand({ Bucket: bucket }));
      result[bucket] = 'existing';
    } catch {
      await s3.send(new CreateBucketCommand({ Bucket: bucket }));
      result[bucket] = 'created';
    }
  }
  await s3.send(
    new PutBucketPolicyCommand({
      Bucket: MINIO.publicBucket,
      Policy: publicReadPolicy(MINIO.publicBucket),
    }),
  );
  console.log(JSON.stringify(result));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { publicReadPolicy };
