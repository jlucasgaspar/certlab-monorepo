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

output "stage_zone_name_servers" {
  description = "The four Route 53 name servers of stage.certlab.app. The maintainer publishes them as the NS records of stage in the certlab.app zone on Cloudflare. Public values, not sensitive."
  value       = aws_route53_zone.stage.name_servers
}
