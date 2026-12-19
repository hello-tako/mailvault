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

interface R2Source {
  accountId: string;
  token: string;
  bucket: string;
  prefix?: string;
  fetchImpl?: typeof fetch;
}
export function buildR2Manifest(opts: R2Source): Promise<R2Manifest>;
export function snapshotR2(directory: string, opts: R2Source): Promise<string>;
export function verifySnapshot(
  directory: string,
  expectedHash: string,
): Promise<
  Omit<R2Manifest, "objects"> & {
    objects: Array<R2Manifest["objects"][number] & { sha256: string; contentType: string | null }>;
  }
>;
