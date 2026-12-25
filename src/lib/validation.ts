import { z } from "zod";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

export const emailSchema = z
  .string()
  .trim()
  .min(3, "Email is required")
  .max(254)
  .regex(EMAIL_RE, "Enter a valid email address")
  .transform((v) => v.toLowerCase());

export const passwordSchema = z
  .string()
  .min(8, "At least 8 characters")
  .max(72, "At most 72 characters");

export const signInSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, "Password is required"),
});

export const signUpSchema = z.object({
  fullName: z.string().trim().min(2, "Tell us your name").max(80),
  email: emailSchema,
  password: passwordSchema,
});

export const orgSchema = z.object({
  name: z.string().trim().min(2, "At least 2 characters").max(80, "At most 80 characters"),
});

export const taskSchema = z.object({
  title: z.string().trim().min(1, "Title is required").max(160),
  client: z.string().trim().max(120).default(""),
  description: z.string().trim().max(4000).optional().default(""),
  /**
   * Multi-assign. The form posts `assigneeIds` (repeated checkboxes / chips);
   * `assigneeId` is still accepted alone so older callers keep working. At
   * least one person is required — an unassigned task has nobody to show up in
   * "my tasks", which defeats the point of assigning it.
   */
  assigneeIds: z.array(z.string().uuid()).max(25, "At most 25 people on one task").optional(),
  assigneeId: z.string().uuid().optional(),
  estHours: z.coerce.number().min(0.25, "Minimum 0.25h").max(500, "Maximum 500h"),
  progress: z.coerce.number().int().min(0).max(100).default(0),
  status: z.enum(["pending", "in_progress", "in_review", "done"]).default("pending"),
  priority: z.enum(["low", "medium", "high"]).default("medium"),
  deadline: isoDate.nullable().optional(),
  startDate: isoDate.nullable().optional(),
  dueTime: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Pick a valid time")
    .nullable()
    .optional(),
  /**
   * Empty string = nothing chosen (derive the team from the assignees);
   * "none"/"studio-wide" = deliberately studio-wide; a uuid = that team.
   */
  teamId: z
    .union([z.string().uuid(), z.literal(""), z.literal("none"), z.literal("studio-wide")])
    .nullable()
    .optional(),
});

export const memberProgressSchema = z.object({
  taskId: z.string().min(1),
  progress: z.coerce.number().int().min(0).max(100),
  status: z.enum(["pending", "in_progress", "in_review", "done"]),
});

export const reviewTaskSchema = z.object({
  taskId: z.string().min(1),
  decision: z.enum(["approved", "changes_needed"]),
  note: z.string().trim().max(2000).optional().default(""),
});

export const leaveRequestSchema = z.object({
  startDate: isoDate,
  endDate: isoDate,
  note: z.string().trim().max(1000).optional().default(""),
});

export const holidaySchema = z.object({
  date: isoDate,
  name: z.string().trim().min(1, "Give the holiday a name").max(120),
});

export const workingHoursSchema = z.object({
  startHour: z.coerce.number().int().min(0).max(23),
  endHour: z.coerce.number().int().min(1).max(24),
  timeZone: z.string().trim().max(100).nullable().optional(),
}).refine((value) => value.endHour > value.startHour, {
  message: "End hour must be after the start hour; overnight windows are not supported",
});

export const profileSchema = z.object({
  fullName: z.string().trim().min(2, "Tell us your name").max(80),
});

export const commentSchema = z.object({
  taskId: z.string().min(1),
  body: z.string().trim().min(1, "Write a comment first").max(2000),
});

export const deliveryLinkSchema = z.object({
  taskId: z.string().min(1),
  url: z.string().trim().max(2000).refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === "https:" || url.protocol === "http:";
    } catch {
      return false;
    }
  }, "Enter a complete http(s) link"),
  label: z.string().trim().max(120).optional().default(""),
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, "Enter your current password"),
  password: passwordSchema,
  confirm: z.string().min(1, "Confirm your new password"),
}).refine((value) => value.password === value.confirm, { message: "Passwords don't match" });

export const roleSchema = z.enum(["owner", "admin", "member"]);

export const capacitySchema = z.coerce.number().int().min(1, "Minimum 1 hour").max(80, "Maximum 80 hours");

export const inviteSchema = z.object({
  email: z.union([z.literal(""), emailSchema]).optional().default(""),
  role: z.enum(["admin", "member"]).default("member"),
});

export const availabilitySchema = z.object({
  date: isoDate,
  hours: z.array(z.coerce.number().int().min(0).max(23)).max(24),
});

/** Tri-state replacement for availabilitySchema: hour -> free | busy. */
export const availabilityStatesSchema = z.object({
  date: isoDate,
  states: z.record(
    z.string().regex(/^(\d|1\d|2[0-3])$/),
    z.enum(["free", "busy"]),
  ),
});

export const planSchema = z.enum(["free", "pro", "business"]);

export type SignInInput = z.infer<typeof signInSchema>;
export type SignUpInput = z.infer<typeof signUpSchema>;
export type TaskInput = z.infer<typeof taskSchema>;

/** A studio team: a name plus the people in it. */
export const teamSchema = z.object({
  name: z.string().trim().min(1, "Give the team a name").max(60, "Keep it under 60 characters"),
  memberIds: z.array(z.string().uuid()).max(200).default([]),
});
