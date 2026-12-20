import type { Db } from "../db/index.js";
import { DefectService } from "./defects.js";
import { EvidenceService } from "./evidence.js";
import { JobQueue } from "./jobs.js";
import { OrgService } from "./orgs.js";
import { ProjectService } from "./projects.js";
import { RequirementService } from "./requirements.js";
import { RunService } from "./runs.js";
import { TestCaseService } from "./testcases.js";
import { UserService } from "./users.js";

export * from "./defects.js";
export * from "./evidence.js";
export * from "./jobs.js";
export * from "./orgs.js";
export * from "./projects.js";
export * from "./requirements.js";
export * from "./runs.js";
export * from "./testcases.js";
export * from "./users.js";

export interface CoreServices {
  db: Db;
  orgs: OrgService;
  projects: ProjectService;
  requirements: RequirementService;
  testCases: TestCaseService;
  runs: RunService;
  defects: DefectService;
  evidence: EvidenceService;
  users: UserService;
  jobs: JobQueue;
}

export function createCoreServices(db: Db, opts: { evidenceSigningKey: string }): CoreServices {
  const evidence = new EvidenceService(db, opts.evidenceSigningKey);
  return {
    db,
    evidence,
    orgs: new OrgService(db),
    projects: new ProjectService(db),
    requirements: new RequirementService(db),
    testCases: new TestCaseService(db, evidence),
    runs: new RunService(db),
    defects: new DefectService(db, evidence),
    users: new UserService(db, evidence),
    jobs: new JobQueue(db),
  };
}
