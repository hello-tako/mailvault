export interface R2Manifest {
  version: number;
  generatedAt: string;
  bucket: string;
  prefix: string;
  objectCount: number;
  totalBytes: number;
  inventorySha256: string;
  objects: Array<{ key: string; size: number; etag: string; uploaded: string }>;
}

export function buildR2Manifest(opts: {
  accountId: string;
  token: string;
  bucket: string;
  prefix?: string;
  fetchImpl?: typeof fetch;
}): Promise<R2Manifest>;
