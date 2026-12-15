variable "role_name" {
  description = "Name of the IAM role that GitHub Actions assumes, for example stage-certlab-ci-deploy."
  type        = string
}

variable "github_subject" {
  description = "Exact immutable `sub` claim allowed to assume the role: repo:<owner>@<owner-id>/<repo>@<repo-id>:environment:<name>. Wildcards are rejected."
  type        = string

  validation {
    condition     = can(regex("^repo:[A-Za-z0-9_.-]+@[0-9]+/[A-Za-z0-9_.-]+@[0-9]+:environment:[A-Za-z0-9_.-]+$", var.github_subject))
    error_message = "The subject must be repo:<owner>@<owner-id>/<repo>@<repo-id>:environment:<name>, with no wildcard."
  }
}

variable "state_bucket_name" {
  description = "Name of the Terraform state bucket. Supplied privately, never committed."
  type        = string
  sensitive   = true
}

variable "state_key" {
  description = "Key of the state object the role may read and write, for example envs/stage/terraform.tfstate."
  type        = string
}

variable "max_session_duration" {
  description = "Maximum session duration of the role, in seconds."
  type        = number
  default     = 3600

  validation {
    condition     = var.max_session_duration == 3600
    error_message = "Keep the session at one hour, the IAM minimum. A longer session needs its own decision."
  }
}

variable "api_name" {
  description = "Name shared by the stage API Lambda function, its execution role and its log group suffix, for example stage-certlab-api. The CI role gets access only to these exact resources."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9-]{3,64}$", var.api_name))
    error_message = "The API name must be 3 to 64 lowercase letters, digits or hyphens, so it cannot widen an ARN with a wildcard or a path."
  }
}

variable "api_domain_name" {
  description = "Custom domain of the stage API, for example api.stage.certlab.app. The CI role may request an ACM certificate only for this exact name, and reads and updates only this custom domain and its mappings. Creating a domain name cannot be limited to it by ARN; see docs/github-oidc-runbook.md#custom-domain-on-create."
  type        = string

  validation {
    condition     = can(regex("^([a-z0-9]([a-z0-9-]*[a-z0-9])?\\.)+[a-z]{2,}$", var.api_domain_name))
    error_message = "The domain must be a lowercase host name with no wildcard."
  }
}
