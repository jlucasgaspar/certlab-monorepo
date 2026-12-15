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

output "api_domain_target" {
  description = "Target host name of the stage API custom domain (d-<id>.execute-api.<region>.amazonaws.com), for the api.stage CNAME on Cloudflare. Sensitive: the log redaction rewrites execute-api host names, so the maintainer reads it in the API Gateway console or with the read-only profile (docs/stage-api-deploy.md#domain-sequence)."
  value       = aws_apigatewayv2_domain_name.api.domain_name_configuration[0].target_domain_name
  sensitive   = true
}
