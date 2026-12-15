output "ci_role_arn" {
  description = "ARN of the GitHub Actions CI role. Sensitive: it contains the account ID."
  value       = module.github_oidc.role_arn
  sensitive   = true
}

output "api_url" {
  description = "URL of the stage API on its custom domain, the single source for the smoke test. The domain is public; the output stays sensitive so the workflow masks it as before (docs/stage-api-deploy.md#stage-url-before-and-after-the-domain)."
  value       = "https://${aws_apigatewayv2_api_mapping.api.domain_name}"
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
  description = "Target host name of the stage API custom domain, for the api.stage CNAME on Cloudflare. Sensitive, so it stays out of the log; see docs/stage-api-deploy.md#custom-domain-target."
  value       = aws_apigatewayv2_domain_name.api.domain_name_configuration[0].target_domain_name
  sensitive   = true
}
