import {
  ProjectArtifactModel,
  type ArtifactLanguage,
} from '../../../models/index.js';

export interface ProjectArtifactRecord {
  id: string;
  userId: string;
  taskId: string;
  conversationId: string | null;
  filename: string;
  language: ArtifactLanguage;
  content: string;
  sizeBytes: number;
  contentHash: string;
  version: number;
  lastExecutionId: string | null;
  verified: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface SaveArtifactData {
  userId: string;
  taskId: string;
  conversationId?: string | null;
  filename: string;
  language: ArtifactLanguage;
  content: string;
  sizeBytes: number;
  contentHash: string;
  lastExecutionId?: string | null;
  verified: boolean;
}

export interface ProjectArtifactRepository {
  findByFilename(
    userId: string,
    filename: string,
  ): Promise<ProjectArtifactRecord | null>;
  findById(
    userId: string,
    artifactId: string,
  ): Promise<ProjectArtifactRecord | null>;
  listByUser(
    userId: string,
    taskId?: string,
  ): Promise<ProjectArtifactRecord[]>;
  createNew(data: SaveArtifactData): Promise<ProjectArtifactRecord>;
  overwriteExisting(data: SaveArtifactData): Promise<ProjectArtifactRecord | null>;
  deleteById(userId: string, artifactId: string): Promise<boolean>;
}

function toRecord(doc: Record<string, unknown>): ProjectArtifactRecord {
  return {
    id: String(doc._id),
    userId: String(doc.userId),
    taskId: String(doc.taskId),
    conversationId: doc.conversationId ? String(doc.conversationId) : null,
    filename: String(doc.filename),
    language: doc.language as ArtifactLanguage,
    content: String(doc.content),
    sizeBytes: Number(doc.sizeBytes),
    contentHash: String(doc.contentHash),
    version: Number(doc.version),
    lastExecutionId: doc.lastExecutionId ? String(doc.lastExecutionId) : null,
    verified: Boolean(doc.verified),
    createdAt: doc.createdAt instanceof Date ? doc.createdAt.toISOString() : undefined,
    updatedAt: doc.updatedAt instanceof Date ? doc.updatedAt.toISOString() : undefined,
  };
}

export class MongoProjectArtifactRepository implements ProjectArtifactRepository {
  async findByFilename(
    userId: string,
    filename: string,
  ): Promise<ProjectArtifactRecord | null> {
    const doc = await ProjectArtifactModel.findOne({ userId, filename }).lean();
    return doc ? toRecord(doc as Record<string, unknown>) : null;
  }

  async findById(
    userId: string,
    artifactId: string,
  ): Promise<ProjectArtifactRecord | null> {
    const doc = await ProjectArtifactModel.findOne({
      _id: artifactId,
      userId,
    }).lean();
    return doc ? toRecord(doc as Record<string, unknown>) : null;
  }

  async listByUser(
    userId: string,
    taskId?: string,
  ): Promise<ProjectArtifactRecord[]> {
    const filter: Record<string, unknown> = { userId };
    if (taskId) filter.taskId = taskId;
    const docs = await ProjectArtifactModel.find(filter)
      .sort({ updatedAt: -1 })
      .limit(100)
      .lean();
    return docs.map((d) => toRecord(d as Record<string, unknown>));
  }

  async createNew(data: SaveArtifactData): Promise<ProjectArtifactRecord> {
    const created = await ProjectArtifactModel.create({
      userId: data.userId,
      taskId: data.taskId,
      conversationId: data.conversationId ?? null,
      filename: data.filename,
      language: data.language,
      content: data.content,
      sizeBytes: data.sizeBytes,
      contentHash: data.contentHash,
      version: 1,
      lastExecutionId: data.lastExecutionId ?? null,
      verified: data.verified,
    });
    return toRecord(created.toObject() as unknown as Record<string, unknown>);
  }

  async overwriteExisting(
    data: SaveArtifactData,
  ): Promise<ProjectArtifactRecord | null> {
    const updated = await ProjectArtifactModel.findOneAndUpdate(
      { userId: data.userId, filename: data.filename },
      {
        $set: {
          taskId: data.taskId,
          conversationId: data.conversationId ?? null,
          language: data.language,
          content: data.content,
          sizeBytes: data.sizeBytes,
          contentHash: data.contentHash,
          lastExecutionId: data.lastExecutionId ?? null,
          verified: data.verified,
        },
        $inc: { version: 1 },
      },
      { returnDocument: 'after' },
    ).lean();
    return updated ? toRecord(updated as Record<string, unknown>) : null;
  }

  async deleteById(userId: string, artifactId: string): Promise<boolean> {
    const deleted = await ProjectArtifactModel.findOneAndDelete({
      _id: artifactId,
      userId,
    }).lean();
    return Boolean(deleted);
  }
}
