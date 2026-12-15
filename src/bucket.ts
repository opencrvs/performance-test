/**
 * Stores the files of generated records in the bucket of the documents service.
 * Environment variables, as in the documents service: S3_ENDPOINT, S3_BUCKET, S3_BUCKET_REGION, S3_ACCESS_KEY, S3_SECRET_KEY
 */

import { readFileSync } from "fs";
import { join } from "path";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { FileFieldValue } from "@opencrvs/toolkit/events";
import { SAMPLE_FILES } from "./declaration";

export type RecordFile = {
  value: FileFieldValue;
  createdBy: string;
};

export type StoreFiles = (files: RecordFile[]) => Promise<void>;

const PARALLEL_UPLOADS = 32;

export function createFileStore(): StoreFiles {
  const bucket = process.env.S3_BUCKET ?? "ocrvs";
  const client = new S3Client({
    endpoint: process.env.S3_ENDPOINT ?? "http://localhost:3535",
    region: process.env.S3_BUCKET_REGION ?? "local",
    credentials: {
      accessKeyId: process.env.S3_ACCESS_KEY ?? "rustfsadmin",
      secretAccessKey: process.env.S3_SECRET_KEY ?? "rustfsadmin",
    },
    forcePathStyle: true,
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });

  const bytesByFilename = new Map(
    SAMPLE_FILES.map(({ filename }) => [
      filename,
      readFileSync(join(__dirname, "..", "fixtures", filename)),
    ])
  );

  async function storeFile({ value, createdBy }: RecordFile): Promise<void> {
    const body = bytesByFilename.get(value.originalFilename);
    if (!body) {
      throw new Error(`There is no sample file ${value.originalFilename}`);
    }

    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: value.path,
        Body: body,
        ContentType: value.type,
        // The documents service lets only this user replace or delete the file.
        Metadata: { "created-by": createdBy },
      })
    );
  }

  return async (files) => {
    for (let i = 0; i < files.length; i += PARALLEL_UPLOADS) {
      await Promise.all(files.slice(i, i + PARALLEL_UPLOADS).map(storeFile));
    }
  };
}
