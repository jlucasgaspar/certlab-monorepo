# The stage environment. The API is in api.tf; later issues add the web app.

module "github_oidc" {
  source = "../../modules/github-oidc"

  role_name         = "stage-certlab-ci-deploy"
  github_subject    = "repo:jlucasgaspar@40281568/certlab-monorepo@1473495363:environment:stage"
  state_bucket_name = var.state_bucket_name
  state_key         = "envs/stage/terraform.tfstate"
  api_name          = local.api_name
  api_domain_name   = local.api_domain_name
}
