variable "aws_region" {
  description = "AWS region of the stage environment."
  type        = string
  default     = "us-east-1"
}

variable "allowed_account_id" {
  description = "ID of the certlab-stage account. Terraform refuses to run in any other account. Supplied privately."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.allowed_account_id))
    error_message = "The account ID must be 12 digits."
  }
}

variable "state_bucket_name" {
  description = "Name of the state bucket created by infra/bootstrap/stage. The CI role may use only the stage state key in it. Supplied privately."
  type        = string
  sensitive   = true

  validation {
    condition     = can(regex("^stage-certlab-tfstate-[a-z0-9]{8,24}$", var.state_bucket_name))
    error_message = "The bucket name must be stage-certlab-tfstate- followed by the private suffix."
  }
}

variable "lambda_package_path" {
  description = "Path of the Lambda zip built by `pnpm --filter @certlab/api package:lambda`. It is a variable so that `terraform validate` works without the zip. The workflow builds it before the plan."
  type        = string
  default     = "../../../apps/api/dist/lambda-package/lambda.zip"
}

variable "auth_enabled" {
  description = "AUTH_ENABLED of the API. true mounts /auth/* and its CORS; false leaves them unmounted, so they answer the application 404 and the function reads no auth secret. Changed only by a reviewed pull request (docs/auth-contract.md#roll-back)."
  type        = bool
  default     = false
  nullable    = false
}

variable "auth_secret_version" {
  description = "AUTH_SECRET_VERSION of the API, not secret. Raise it in a pull request after the maintainer stores a new /certlab/stage/auth/secret: the configuration change replaces every execution environment, and the new ones read the new secret (docs/auth-contract.md#roll-back)."
  type        = number
  default     = 1
  nullable    = false

  validation {
    condition     = var.auth_secret_version >= 1 && floor(var.auth_secret_version) == var.auth_secret_version
    error_message = "The auth secret version must be a whole number, 1 or more."
  }
}
