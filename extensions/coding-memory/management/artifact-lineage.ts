import type {
	CandidateAction,
	MemoryCandidate,
	MemoryRecord,
	MemoryScope,
	MemoryStatus,
} from "../memory-store.ts";
import type { ScopedMemoryStore } from "../scoped-memory-store.ts";
import type { ExtractionJob } from "../storage/extraction-store.ts";

export type ArtifactLineageRequest =
	| { readonly artifactKind: "memory"; readonly artifactId: string; readonly scope?: MemoryScope }
	| { readonly artifactKind: "candidate"; readonly artifactId: string; readonly scope?: MemoryScope }
	| { readonly artifactKind: "capsule"; readonly artifactId: string; readonly scope?: MemoryScope };

export interface MemoryLineageRef {
	readonly kind: "memory";
	readonly id: string;
	readonly scope: MemoryScope;
	readonly status: MemoryStatus;
}

export interface CandidateLineageRef {
	readonly kind: "candidate";
	readonly id: string;
	readonly status: MemoryCandidate["status"];
}

export type ArtifactLineageRef = MemoryLineageRef | CandidateLineageRef;
export type SourceRelationship = "original" | "candidate-occurrence" | "reinforcement";
export type JobRelationship = "generated-artifact" | "candidate-generation" | "reinforcement";

export interface ArtifactSourceLineage {
	readonly relationship: SourceRelationship;
	readonly sessionId: string;
	readonly entryId?: string;
	readonly excerpt?: string;
	readonly candidateId?: string;
	readonly extractionJobId?: string;
}

export interface ExtractionJobLineage {
	readonly id: string;
	readonly relationships: readonly JobRelationship[];
	readonly available: boolean;
	readonly status?: ExtractionJob["status"];
	readonly mode?: ExtractionJob["mode"];
	readonly sessionId?: string;
	readonly branchId?: string;
	readonly startEntryId?: string;
	readonly endEntryId?: string;
}

export interface CandidateMemoryLineage {
	readonly candidateId: string;
	readonly status: MemoryCandidate["status"];
	readonly proposedAction: CandidateAction;
	readonly relationship: "accepted-as";
}

export interface MemoryEvidenceLineage {
	readonly occurrenceId: string;
	readonly extractionJobId: string;
	readonly sourceSessionId: string;
	readonly sourceEntryId: string;
	readonly createdAt: string;
}

export interface MemoryInjectionLineage {
	readonly injectionId: string;
	readonly sessionId: string;
	readonly sessionEntryId?: string;
	readonly createdAt: string;
	readonly position: number;
	readonly score: number;
	readonly reasons: readonly string[];
	readonly estimatedTokens: number;
}

export interface ArtifactLineage {
	readonly artifact: ArtifactLineageRef;
	readonly sources: readonly ArtifactSourceLineage[];
	readonly jobs: readonly ExtractionJobLineage[];
	readonly candidates: readonly CandidateMemoryLineage[];
	readonly reinforcementCount: number;
	readonly evidence: readonly MemoryEvidenceLineage[];
	readonly supersedes?: MemoryLineageRef;
	readonly supersededBy: readonly MemoryLineageRef[];
	readonly injections: readonly MemoryInjectionLineage[];
	readonly targetMemory?: MemoryLineageRef;
	readonly relatedMemory?: MemoryLineageRef;
	readonly acceptedMemory?: MemoryLineageRef;
}

export type ArtifactLineageResult =
	| { readonly ok: true; readonly lineage: ArtifactLineage }
	| { readonly ok: false; readonly error: { readonly code: "not-found" | "capability-unavailable"; readonly message: string } };

function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
		for (const nested of Object.values(value)) deepFreeze(nested);
		Object.freeze(value);
	}
	return value;
}

function memoryRef(memory: MemoryRecord): MemoryLineageRef {
	return {
		kind: "memory",
		id: memory.id,
		scope: memory.scope,
		status: memory.status,
	};
}

function sourceKey(source: ArtifactSourceLineage): string {
	return [
		source.sessionId,
		source.entryId ?? "",
		source.relationship,
		source.candidateId ?? "",
		source.extractionJobId ?? "",
	].join("\u0000");
}

function compareSources(left: ArtifactSourceLineage, right: ArtifactSourceLineage): number {
	return sourceKey(left).localeCompare(sourceKey(right));
}

const JOB_RELATIONSHIP_ORDER: readonly JobRelationship[] = [
	"generated-artifact",
	"candidate-generation",
	"reinforcement",
];

interface PendingJobLineage {
	job?: ExtractionJob;
	relationships: Set<JobRelationship>;
}

function jobLineage(id: string, value: PendingJobLineage): ExtractionJobLineage {
	const relationships = JOB_RELATIONSHIP_ORDER.filter((relationship) => value.relationships.has(relationship));
	if (!value.job) return { id, relationships, available: false };
	return {
		id,
		relationships,
		available: true,
		status: value.job.status,
		mode: value.job.mode,
		sessionId: value.job.sessionId,
		branchId: value.job.branchId,
		startEntryId: value.job.startEntryId,
		endEntryId: value.job.endEntryId,
	};
}

export class ArtifactLineageService {
	private readonly store: ScopedMemoryStore;

	constructor(store: ScopedMemoryStore) {
		this.store = store;
	}

	getArtifactLineage(input: ArtifactLineageRequest): ArtifactLineageResult {
		if (input.artifactKind === "capsule") {
			return deepFreeze({
				ok: false,
				error: { code: "capability-unavailable", message: "Capsule lineage is not available" },
			});
		}
		if (input.artifactKind === "candidate") return this.candidateLineage(input.artifactId);
		return this.memoryLineage(input.scope ?? "project", input.artifactId);
	}

	private addJob(
		jobs: Map<string, PendingJobLineage>,
		jobId: string | undefined,
		relationship: JobRelationship,
	): void {
		if (!jobId) return;
		const current = jobs.get(jobId) ?? { job: this.store.getExtractionJob(jobId), relationships: new Set() };
		current.relationships.add(relationship);
		jobs.set(jobId, current);
	}

	private getMemoryRef(scope: MemoryScope, id: string | undefined): MemoryLineageRef | undefined {
		if (!id) return undefined;
		const memory = this.store.getMemory(scope, id);
		return memory ? memoryRef(memory) : undefined;
	}

	private candidateSources(candidate: MemoryCandidate): ArtifactSourceLineage[] {
		const sources = candidate.occurrences.map((occurrence) => ({
			relationship: "candidate-occurrence" as const,
			sessionId: occurrence.sourceSessionId,
			entryId: occurrence.sourceEntryId,
			excerpt: occurrence.sourceExcerpt,
			candidateId: candidate.id,
			extractionJobId: occurrence.extractionJobId,
		}));
		if (sources.length === 0) {
			sources.push({
				relationship: "candidate-occurrence",
				sessionId: candidate.sourceSessionId,
				entryId: candidate.sourceEntryId,
				excerpt: candidate.sourceExcerpt,
				candidateId: candidate.id,
				extractionJobId: candidate.extractionJobId,
			});
		}
		return sources;
	}

	private memoryLineage(scope: MemoryScope, id: string): ArtifactLineageResult {
		if (scope === "global" && !this.store.global) {
			return deepFreeze({
				ok: false,
				error: { code: "capability-unavailable", message: "Global memory lineage is not available" },
			});
		}
		const memory = this.store.getMemory(scope, id);
		if (!memory) {
			return deepFreeze({ ok: false, error: { code: "not-found", message: `Memory not found: ${id}` } });
		}
		const candidates = this.store.listAcceptedMemoryCandidates(id, scope);
		const sources = new Map<string, ArtifactSourceLineage>();
		const jobs = new Map<string, PendingJobLineage>();
		for (const candidate of candidates) {
			for (const source of this.candidateSources(candidate)) sources.set(sourceKey(source), source);
			this.addJob(jobs, candidate.extractionJobId, "candidate-generation");
			for (const occurrence of candidate.occurrences) {
				this.addJob(jobs, occurrence.extractionJobId, "candidate-generation");
			}
		}
		if (memory.sourceSessionId) {
			const alreadyRepresented = [...sources.values()].some((source) =>
				source.sessionId === memory.sourceSessionId && source.entryId === memory.sourceEntryId);
			if (!alreadyRepresented) {
				const source: ArtifactSourceLineage = {
					relationship: "original",
					sessionId: memory.sourceSessionId,
					entryId: memory.sourceEntryId,
				};
				sources.set(sourceKey(source), source);
			}
		}
		for (const extractionOperation of this.store.listArtifactExtractionOperations(id)) {
			if (extractionOperation.resultKind === "active") {
				this.addJob(jobs, extractionOperation.jobId, "generated-artifact");
			}
		}
		const evidence = this.store.listMemoryEvidenceOccurrences(scope, id).map((occurrence) => {
			const source: ArtifactSourceLineage = {
				relationship: "reinforcement",
				sessionId: occurrence.sourceSessionId,
				entryId: occurrence.sourceEntryId,
				extractionJobId: occurrence.extractionJobId,
			};
			sources.set(sourceKey(source), source);
			this.addJob(jobs, occurrence.extractionJobId, "reinforcement");
			return {
				occurrenceId: occurrence.id,
				extractionJobId: occurrence.extractionJobId,
				sourceSessionId: occurrence.sourceSessionId,
				sourceEntryId: occurrence.sourceEntryId,
				createdAt: occurrence.createdAt,
			};
		});
		const supersededBy = this.store.listMemories()
			.filter((candidate) => candidate.scope === scope && candidate.supersedesId === id)
			.map(memoryRef)
			.sort((left, right) => left.id.localeCompare(right.id));
		const injections = this.store.listMemoryInjectionOccurrences(scope, id).map((occurrence) => ({
			injectionId: occurrence.injectionId,
			sessionId: occurrence.sessionId,
			sessionEntryId: occurrence.sessionEntryId,
			createdAt: occurrence.createdAt,
			position: occurrence.position,
			score: occurrence.score,
			reasons: occurrence.reasons,
			estimatedTokens: occurrence.estimatedTokens,
		}));
		return deepFreeze({
			ok: true,
			lineage: {
				artifact: memoryRef(memory),
				sources: [...sources.values()].sort(compareSources),
				jobs: [...jobs.entries()].sort(([left], [right]) => left.localeCompare(right))
					.map(([jobId, value]) => jobLineage(jobId, value)),
				candidates: candidates.map((candidate) => ({
					candidateId: candidate.id,
					status: candidate.status,
					proposedAction: candidate.proposedAction,
					relationship: "accepted-as" as const,
				})),
				reinforcementCount: evidence.length,
				evidence,
				...(memory.supersedesId ? { supersedes: this.getMemoryRef(scope, memory.supersedesId) } : {}),
				supersededBy,
				injections,
			},
		});
	}

	private candidateLineage(id: string): ArtifactLineageResult {
		const candidate = this.store.getMemoryCandidate(id);
		if (!candidate) {
			return deepFreeze({ ok: false, error: { code: "not-found", message: `Candidate not found: ${id}` } });
		}
		const sources = this.candidateSources(candidate);
		const jobs = new Map<string, PendingJobLineage>();
		this.addJob(jobs, candidate.extractionJobId, "candidate-generation");
		for (const occurrence of candidate.occurrences) {
			this.addJob(jobs, occurrence.extractionJobId, "candidate-generation");
		}
		const targetMemory = this.getMemoryRef(candidate.proposedScope, candidate.targetMemoryId);
		const relatedMemory = this.getMemoryRef(candidate.proposedScope, candidate.relatedMemoryId);
		const acceptedMemory = this.getMemoryRef(candidate.proposedScope, candidate.acceptedMemoryId);
		return deepFreeze({
			ok: true,
			lineage: {
				artifact: { kind: "candidate", id: candidate.id, status: candidate.status },
				sources: [...new Map(sources.map((source) => [sourceKey(source), source])).values()].sort(compareSources),
				jobs: [...jobs.entries()].sort(([left], [right]) => left.localeCompare(right))
					.map(([jobId, value]) => jobLineage(jobId, value)),
				candidates: [],
				reinforcementCount: 0,
				evidence: [],
				supersededBy: [],
				injections: [],
				...(targetMemory ? { targetMemory } : {}),
				...(relatedMemory ? { relatedMemory } : {}),
				...(acceptedMemory ? { acceptedMemory } : {}),
			},
		});
	}
}
