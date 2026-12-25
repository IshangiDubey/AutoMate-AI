import { DatasetModel, type DatasetFormat } from '../../../models/index.js';
import type { ColumnType } from './datasetParser.js';

export interface DatasetRecord {
  id: string;
  userId: string;
  name: string;
  format: DatasetFormat;
  sizeBytes: number;
  contentHash: string;
  rowCount: number;
  columns: string[];
  columnTypes: Record<string, ColumnType>;
  warnings: string[];
  content: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface CreateDatasetData {
  userId: string;
  name: string;
  format: DatasetFormat;
  sizeBytes: number;
  contentHash: string;
  rowCount: number;
  columns: string[];
  columnTypes: Record<string, ColumnType>;
  warnings: string[];
  content: string;
}

export interface DatasetRepository {
  findById(userId: string, datasetId: string): Promise<DatasetRecord | null>;
  listByUser(userId: string): Promise<Omit<DatasetRecord, 'content'>[]>;
  create(data: CreateDatasetData): Promise<DatasetRecord>;
  deleteById(userId: string, datasetId: string): Promise<boolean>;
}

function toRecord(doc: Record<string, unknown>): DatasetRecord {
  return {
    id: String(doc._id),
    userId: String(doc.userId),
    name: String(doc.name),
    format: doc.format as DatasetFormat,
    sizeBytes: Number(doc.sizeBytes),
    contentHash: String(doc.contentHash),
    rowCount: Number(doc.rowCount),
    columns: Array.isArray(doc.columns) ? doc.columns.map(String) : [],
    columnTypes: (doc.columnTypes ?? {}) as Record<string, ColumnType>,
    warnings: Array.isArray(doc.warnings) ? doc.warnings.map(String) : [],
    content: typeof doc.content === 'string' ? doc.content : '',
    createdAt: doc.createdAt instanceof Date ? doc.createdAt.toISOString() : undefined,
    updatedAt: doc.updatedAt instanceof Date ? doc.updatedAt.toISOString() : undefined,
  };
}

export class MongoDatasetRepository implements DatasetRepository {
  async findById(
    userId: string,
    datasetId: string,
  ): Promise<DatasetRecord | null> {
    const doc = await DatasetModel.findOne({ _id: datasetId, userId }).lean();
    return doc ? toRecord(doc as Record<string, unknown>) : null;
  }

  async listByUser(userId: string): Promise<Omit<DatasetRecord, 'content'>[]> {
    const docs = await DatasetModel.find({ userId })
      .select('-content')
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    return docs.map((d) => {
      const rec = toRecord(d as Record<string, unknown>);
      const { content: _omit, ...meta } = rec;
      void _omit;
      return meta;
    });
  }

  async create(data: CreateDatasetData): Promise<DatasetRecord> {
    const created = await DatasetModel.create(data);
    return toRecord(created.toObject() as unknown as Record<string, unknown>);
  }

  async deleteById(userId: string, datasetId: string): Promise<boolean> {
    const deleted = await DatasetModel.findOneAndDelete({
      _id: datasetId,
      userId,
    }).lean();
    return Boolean(deleted);
  }
}
