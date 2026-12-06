export enum ExitCode {
  Ok = 0,
  ReviewFailed = 1,
  BadInput = 2,
  TreeChanged = 3,
  NoProvider = 4,
  SetupError = 5,
}

export class ReviewerExit extends Error {
  public constructor(
    public readonly code: ExitCode,
    message: string,
  ) {
    super(message)
  }
}
