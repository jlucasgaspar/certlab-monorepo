# The certificate of the stage API domain (LAB-37, step 1). All DNS of certlab.app stays on
# Cloudflare, with no Route 53 hosted zone: the maintainer creates the validation CNAME from the
# output api_certificate_validation_records by hand. The sequence is in
# docs/stage-api-deploy.md#domain-sequence.

locals {
  api_domain_name = "api.stage.certlab.app"
}

# Public, validated by DNS. ACM renews it automatically while the validation CNAME stays in place
# and the certificate is in use. Export is disabled explicitly, so the CI policy can require
# acm:Export = DISABLED: an exportable public certificate has a charge.
resource "aws_acm_certificate" "api" {
  domain_name       = local.api_domain_name
  validation_method = "DNS"

  options {
    export = "DISABLED"
  }
}
