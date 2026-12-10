output "ci_role_arn" {
  description = "ARN of the GitHub Actions CI role. Sensitive: it contains the account ID."
  value       = module.github_oidc.role_arn
  sensitive   = true
}

output "api_url" {
  description = "Default execute-api URL of the stage API. Sensitive: CI masks it and keeps it out of the job summary. Single source of the URL until the custom domain (LAB-37)."
  value       = aws_apigatewayv2_stage.default.invoke_url
  sensitive   = true
}
