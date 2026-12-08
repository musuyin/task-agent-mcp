export class TaskError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function requireCondition(condition, code, message) {
  if (!condition) throw new TaskError(code, message);
}
