const machineText = Symbol("machineText")

export function withMachineMessage<T extends Error>(error: T, text: string): T {
  if (text !== error.message) Object.defineProperty(error, machineText, { value: text })
  return error
}

export function machineMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  return machineText in error && typeof error[machineText] === "string" ? error[machineText] : error.message
}
