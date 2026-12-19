export interface VerifyBackupReport {
  ok: boolean;
  file: string;
  bytes: number;
  sha256: string;
  integrity: string;
  foreignKeysOk: boolean;
  tableCount: number;
  triggerCount: number;
  virtualTables: string[];
  ftsRows: number | null;
  mailReferences?: number;
  totalRows: number;
  tables: Record<string, number>;
  errors: string[];
}

export function sha256Buffer(buf: Buffer | Uint8Array): string;
export function verifyBackupFile(opts: {
  file: string;
  manifest?: string;
  snapshotObjects?: Array<{ key: string; size: number }>;
  sqliteBin?: string;
}): VerifyBackupReport;
