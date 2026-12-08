import type { ProviderPermissionRequest } from "@getpaseo/plugin/server/provider";

export function permissionRequest(id: string, request: any): ProviderPermissionRequest {
  const name = request.tool_name ?? "Tool",
    original = request.input ?? {};
  const question = name === "AskUserQuestion" && Array.isArray(original.questions);
  const plan = name === "ExitPlanMode";
  const first = question
    ? original.questions.find((value: any) => typeof value?.question === "string")
    : undefined;
  return {
    id,
    name,
    kind: question ? "question" : plan ? "plan" : "tool",
    ...(first ? { title: first.question, description: first.header } : {}),
    ...(plan
      ? {
          title: "Approve implementation plan",
          detail: {
            type: "plan",
            text:
              typeof original.plan === "string"
                ? original.plan
                : "Approve the plan to continue implementation.",
          } as const,
        }
      : {}),
    input: question
      ? {
          ...original,
          questions: original.questions.map((value: any) => ({ ...value, allowOther: true })),
        }
      : original,
    ...(Array.isArray(request.permission_suggestions)
      ? { suggestions: request.permission_suggestions }
      : {}),
    actions: [
      {
        id: "allow",
        label: question ? "Submit answers" : plan ? "Approve plan" : "Allow once",
        behavior: "allow",
        variant: "primary",
        ...(plan ? { intent: "implement_resume" as const } : {}),
      },
      {
        id: "deny",
        label: question ? "Dismiss" : plan ? "Revise plan" : "Deny",
        behavior: "deny",
        ...(plan ? { intent: "dismiss" as const } : {}),
      },
    ],
  };
}

export function permissionInput(request: any, updated?: Record<string, any>) {
  const input = { ...(request.input ?? {}), ...(updated ?? {}) };
  if (request.tool_name !== "AskUserQuestion" || !Array.isArray(input.questions)) return input;
  const answers: Record<string, string> = {};
  for (const question of input.questions) {
    if (typeof question?.question !== "string") continue;
    const answer = input.answers?.[question.question] ?? input.answers?.[question.header];
    if (typeof answer !== "string" || !answer.trim())
      throw new Error(`An answer is required for: ${question.question}`);
    answers[question.question] = answer;
  }
  return {
    ...input,
    questions: input.questions.map(({ allowOther: _uiOnly, ...question }: any) => question),
    answers,
  };
}
