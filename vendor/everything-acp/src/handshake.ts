import { AdapterError } from './types.js';

interface PeerInfo { name:string; version:string }
interface ReportedAgent { name?:string; version?:string; omitted?:('name'|'version')[] }
export interface HandshakeEvidence { protocolVersion:number; reportedAgent:ReportedAgent | null }
const identityBytes = 4096;
const fits = (value:string) => value.length <= identityBytes && Buffer.byteLength(value) <= identityBytes;
export const validExpectedAgent = (name:unknown): name is string => typeof name === 'string' && fits(name) && !!name.trim();

export function handshakeEvidence(init: {protocolVersion:number; agentInfo?:PeerInfo | null | undefined}): HandshakeEvidence {
  if (!init.agentInfo) return {protocolVersion:init.protocolVersion,reportedAgent:null};
  const agent: ReportedAgent = {};
  for (const key of ['name','version'] as const) {
    if (fits(init.agentInfo[key])) agent[key] = init.agentInfo[key];
    else (agent.omitted ??= []).push(key);
  }
  return {protocolVersion:init.protocolVersion,reportedAgent:agent};
}

export function requireAgentName(info: PeerInfo | null | undefined, expected:string) {
  if (!info?.name) throw new AdapterError('agent_name_missing','The peer did not report an agent name. No session was opened.');
  if (info.name !== expected) throw new AdapterError('agent_name_mismatch','The reported agent name differs from the expected name. No session was opened.');
}
