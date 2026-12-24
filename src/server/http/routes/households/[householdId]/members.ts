import { z } from "zod";
import {
  addHouseholdMember,
  listHouseholdMembers,
  listRegisteredUserCandidates,
  removeHouseholdMember,
  transferHouseholdOwnership,
} from "@/server/workspace-repository";
import { json } from "@/server/http/json";
import { read, write } from "@/server/http/wrap";

const addMemberSchema = z.object({ userId: z.uuid() });
const removeMemberSchema = z.object({ userId: z.uuid() });
const transferOwnerSchema = z.object({ userId: z.uuid() });

/**
 * Household roster: members and, for an owner or instance admin, who else
 * could be added (#735 port).
 *
 * It answers 404 on a household the caller cannot see (inside
 * `listHouseholdMembers`).
 */
export const GET = read(
  async (event, session) => {
    const householdId = event.params.householdId;
    const members = await listHouseholdMembers(session.user.id, householdId);
    const currentUser = members.find((member) => member.id === session.user.id);
    const candidates = session.user.isInstanceAdmin || currentUser?.role === "owner"
      ? await listRegisteredUserCandidates(session.user.id, householdId)
      : [];
    return json({ members, candidates }, { headers: { "cache-control": "no-store" } });
  },
);

export const POST = write(async (event, session) => {
  const householdId = event.params.householdId;
  const { userId } = addMemberSchema.parse(await event.request.json());
  const members = await addHouseholdMember(session.user.id, householdId, userId);
  const candidates = await listRegisteredUserCandidates(session.user.id, householdId);
  return json({ members, candidates }, { headers: { "cache-control": "no-store" } });
});

export const DELETE = write(async (event, session) => {
  const householdId = event.params.householdId;
  const { userId } = removeMemberSchema.parse(await event.request.json());
  const members = await removeHouseholdMember(session.user.id, householdId, userId);
  const candidates = userId === session.user.id
    ? []
    : await listRegisteredUserCandidates(session.user.id, householdId);
  return json({ members, candidates }, { headers: { "cache-control": "no-store" } });
});

export const PATCH = write(async (event, session) => {
  const householdId = event.params.householdId;
  const { userId } = transferOwnerSchema.parse(await event.request.json());
  const members = await transferHouseholdOwnership(session.user.id, householdId, userId);
  const actor = members.find((member) => member.id === session.user.id);
  const candidates = session.user.isInstanceAdmin || actor?.role === "owner"
    ? await listRegisteredUserCandidates(session.user.id, householdId)
    : [];
  return json({ members, candidates }, { headers: { "cache-control": "no-store" } });
});
