# The shared multi-tenant host for qualvane.com and qualvane.ai, plus account-level pieces:
# the container registry and the role GitHub Actions uses to deploy (OIDC, no stored AWS keys).

terraform {
  required_version = ">= 1.10"
  required_providers {
    aws    = { source = "hashicorp/aws", version = "~> 6.75" }
    random = { source = "hashicorp/random", version = "~> 3.9" }
  }
  # State lives in S3 (native locking). Bucket and region are given at init, see docs/DEPLOYMENT.md:
  #   terraform init -backend-config="bucket=qualvane-tfstate-<account-id>" -backend-config="region=us-east-1"
  backend "s3" {
    key          = "shared/terraform.tfstate"
    encrypt      = true
    use_lockfile = true
  }
}

variable "region" {
  type    = string
  default = "us-east-1"
}

variable "github_repo" {
  description = "owner/name of the repository allowed to deploy."
  type        = string
  default     = "zloustechnology/qualvane"
}

variable "image_tag" {
  description = "Tag for the first deployment; CI deploys later ones."
  type        = string
  default     = "bootstrap"
}

variable "certificate_validated" {
  type    = bool
  default = false
}

variable "web_count" {
  description = "Start at 0 until CI has pushed the first image, then 2."
  type        = number
  default     = 0
}

variable "worker_count" {
  type    = number
  default = 0
}

variable "contact_email" {
  type    = string
  default = ""
}

provider "aws" {
  region = var.region
  default_tags {
    tags = { app = "qualvane", host = "shared", managed-by = "terraform" }
  }
}

data "aws_caller_identity" "me" {}

resource "aws_ecr_repository" "app" {
  name                 = "qualvane"
  image_tag_mutability = "IMMUTABLE"
  image_scanning_configuration { scan_on_push = true }
  encryption_configuration { encryption_type = "AES256" }
}

resource "aws_ecr_lifecycle_policy" "app" {
  repository = aws_ecr_repository.app.name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "keep the last 50 images"
      selection    = { tagStatus = "any", countType = "imageCountMoreThan", countNumber = 50 }
      action       = { type = "expire" }
    }]
  })
}

module "host" {
  source                = "../../modules/host"
  name                  = "qualvane-shared"
  domains               = ["qualvane.com", "www.qualvane.com", "qualvane.ai", "www.qualvane.ai"]
  image                 = "${aws_ecr_repository.app.repository_url}:${var.image_tag}"
  vpc_cidr              = "10.40.0.0/16"
  certificate_validated = var.certificate_validated
  web_count             = var.web_count
  worker_count          = var.worker_count
  contact_email         = var.contact_email
}

# ---------------- GitHub Actions deploy role ----------------

resource "aws_iam_openid_connect_provider" "github" {
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
}

data "aws_iam_policy_document" "github_assume" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    # Only the main branch of this repository, through the "production" environment.
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = ["repo:${var.github_repo}:environment:production"]
    }
  }
}

resource "aws_iam_role" "deploy" {
  name               = "qualvane-github-deploy"
  assume_role_policy = data.aws_iam_policy_document.github_assume.json
}

data "aws_iam_policy_document" "deploy" {
  statement {
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }
  statement {
    actions = [
      "ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:CompleteLayerUpload",
      "ecr:InitiateLayerUpload", "ecr:PutImage", "ecr:UploadLayerPart", "ecr:DescribeImages",
    ]
    resources = [aws_ecr_repository.app.arn]
  }
  statement {
    actions   = ["ecs:DescribeTaskDefinition", "ecs:RegisterTaskDefinition"]
    resources = ["*"]
  }
  statement {
    actions   = ["ecs:UpdateService", "ecs:DescribeServices"]
    resources = ["arn:aws:ecs:${var.region}:${data.aws_caller_identity.me.account_id}:service/${module.host.cluster_name}/*"]
  }
  statement {
    actions   = ["iam:PassRole"]
    resources = module.host.task_role_arns
    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role_policy" "deploy" {
  name   = "deploy"
  role   = aws_iam_role.deploy.id
  policy = data.aws_iam_policy_document.deploy.json
}

output "load_balancer_dns" { value = module.host.load_balancer_dns }
output "certificate_validation_records" { value = module.host.certificate_validation_records }
output "ecr_repository_url" { value = aws_ecr_repository.app.repository_url }
output "deploy_role_arn" { value = aws_iam_role.deploy.arn }
output "cluster_name" { value = module.host.cluster_name }
output "app_secret_arn" { value = module.host.app_secret_arn }
