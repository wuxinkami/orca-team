export function buildMinimalLaunchPrompt({
  role, packId, seatId, memberId, gen, taskId, displayName, seatTier, isHandoff = false
}) {
  const identity = { role, pack: packId, seat: seatId, member: memberId, gen };
  if (taskId) identity.task = taskId;
  if (displayName) identity.name = displayName;
  if (seatTier) identity.tier = seatTier;
  const waitFor = isHandoff ? "上游的 handoff_verify 核验邮件" : "用户指令或上游派工";
  return [
    "使用 orca-team 技能，按下列身份待命。",
    JSON.stringify(identity),
    `收到${waitFor}前，不读取项目代码，不开始工作。`
  ].join("\n");
}
