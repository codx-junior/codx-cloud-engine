// Pure rules for a vertical resize (CPU/RAM) of a server.
//
// The console offers this as "resize", not "migrate": the machine is stopped,
// QEMU is started again with a different -m / -smp, and the disk is deliberately
// left untouched. Shrinking a disk is a filesystem operation, not a QEMU one,
// so it is not part of this action. Keeping the larger disk on a downscale is
// also what makes the operation safe: no tenant data is deleted.

export function resizedSpec(current = {}, target = {}) {
  const cpus = Number(target.cores ?? target.cpus)
  const memory = Number(target.memory)
  return {
    cpus: Number.isFinite(cpus) && cpus > 0 ? Math.round(cpus) : null,
    memory: Number.isFinite(memory) && memory > 0 ? Math.round(memory) : null,
    disk: Number(current.disk) || null,
  }
}

export function resizeProblem(current = {}, target = {}) {
  if (!target || target.id === undefined || target.id === null) return 'unknown server type'
  const spec = resizedSpec(current, target)
  if (!spec.cpus) return 'the target type has no vCPU'
  if (!spec.memory) return 'the target type has no RAM'
  const sameCpu = spec.cpus === Number(current.cpus)
  const sameMemory = spec.memory === Number(current.memory)
  const sameType = Number(target.id) === Number(current.server_type_id)
  if (sameCpu && sameMemory && sameType) return 'the server already has those resources'
  return ''
}

export function memoryCapacityProblem(
  current = {},
  target = {},
  { totalMb = null, otherMb = 0, reserveMb = 2048 } = {}
) {
  const total = Number(totalMb)
  if (!Number.isFinite(total) || total <= 0) return ''
  const memory = Number(target.memory)
  if (!Number.isFinite(memory) || memory <= 0) return 'the target type has no RAM'
  const other = Math.max(0, Number(otherMb) || 0)
  const reserve = Math.max(0, Number(reserveMb) || 0)
  const committed = other + memory * 1024 + reserve
  if (committed <= total) return ''
  const free = Math.max(0, total - other - reserve)
  const freeGb = Math.round((free / 1024) * 10) / 10
  return `not enough host RAM: ${memory} GB requested, about ${freeGb} GB available for another machine`
}
