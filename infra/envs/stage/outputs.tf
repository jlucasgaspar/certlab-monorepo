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

output "api_certificate_validation_records" {
  description = "DNS validation record of the stage API certificate. The maintainer creates it on Cloudflare as a DNS-only CNAME and keeps it, so ACM can renew the certificate. Public values, not sensitive."
  value = [
    for option in aws_acm_certificate.api.domain_validation_options : {
      name  = option.resource_record_name
      type  = option.resource_record_type
      value = option.resource_record_value
    }
  ]
}
