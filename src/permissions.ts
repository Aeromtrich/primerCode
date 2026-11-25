import type { Logger } from "./logger"

export type PermissionKind = "edit" | "shell"

type Ask = (question: string) => Promise<string>

export class PermissionService {
  private readonly always = new Set<PermissionKind>()

  constructor(
    private readonly askUser: Ask,
    private readonly logger: Logger,
  ) {}

  async confirm(kind: PermissionKind, detail: string): Promise<boolean> {
    if (this.always.has(kind)) return true

    const answer = (await this.askUser(
      `\n[permission] ${kind}: ${detail}\nAllow? [y]es / [a]lways this session / [n]o: `,
    ))
      .trim()
      .toLowerCase()

    if (answer === "a" || answer === "always") {
      this.always.add(kind)
      await this.logger.info("permission approved for session", { kind })
      return true
    }

    const approved = answer === "y" || answer === "yes"
    await this.logger.info("permission decision", { kind, approved })
    return approved
  }
}
