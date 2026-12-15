# The custom domain of the stage API (LAB-37). All DNS of certlab.app stays on Cloudflare, with no
# Route 53 hosted zone: the maintainer creates the validation CNAME (step 2) and the api.stage CNAME
# (step 4) by hand. The sequence is in docs/stage-api-deploy.md#domain-sequence.

locals {
  api_domain_name = "api.stage.certlab.app"
}

# Step 1. Public, validated by DNS. ACM renews it automatically while the validation CNAME stays in
# place and the certificate is in use. Export is disabled explicitly, so the CI policy can require
# acm:Export = DISABLED.
resource "aws_acm_certificate" "api" {
  domain_name       = local.api_domain_name
  validation_method = "DNS"

  options {
    export = "DISABLED"
  }
}

# Step 3. Waits until ACM shows the certificate as ISSUED. The validation record lives on
# Cloudflare, so no record FQDN is passed. The wait stays below the 20-minute job timeout.
resource "aws_acm_certificate_validation" "api" {
  certificate_arn = aws_acm_certificate.api.arn

  timeouts {
    create = "10m"
  }
}

# Step 3. Regional custom domain of the HTTP API. Its target host name is what the api.stage CNAME
# points to (output api_domain_target).
resource "aws_apigatewayv2_domain_name" "api" {
  domain_name = local.api_domain_name

  domain_name_configuration {
    certificate_arn = aws_acm_certificate_validation.api.certificate_arn
    endpoint_type   = "REGIONAL"
    security_policy = "TLS_1_2"
  }
}

# Step 3. The root of the domain maps to the $default stage, so /health stays /health.
resource "aws_apigatewayv2_api_mapping" "api" {
  api_id      = aws_apigatewayv2_api.api.id
  domain_name = aws_apigatewayv2_domain_name.api.id
  stage       = aws_apigatewayv2_stage.default.id
}
