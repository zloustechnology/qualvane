# A single-tenant private host for one customer (copy this folder per customer, e.g. envs/acme).
# Same image and code as the shared host, with its own network, database, keys and load balancer.
# Traffic is limited twice: the load balancer only accepts the customer's networks (allowed_cidrs)
# and the app checks the same list again (QUALVANE_IP_ALLOWLIST).
# Moving a tenant here from the shared host: see "Moving a customer to a private host" in docs/DEPLOYMENT.md.

terraform {
  required_version = ">= 1.10"
  required_providers {
    aws    = { source = "hashicorp/aws", version = "~> 6.75" }
    random = { source = "hashicorp/random", version = "~> 3.9" }
  }
  # backend "s3" {
  #   bucket       = "qualvane-tfstate-<account-id>"
  #   key          = "private/acme/terraform.tfstate"
  #   region       = "us-east-1"
  #   encrypt      = true
  #   use_lockfile = true
  # }
}

variable "region" {
  description = "Pick the customer's data-residency region, e.g. eu-central-1."
  type        = string
  default     = "us-east-1"
}

variable "customer" {
  description = "Short lowercase id, used in resource names and the hostname."
  type        = string
  default     = "acme"
}

variable "customer_cidrs" {
  description = "The customer's office/VPN egress ranges. Only these reach the host."
  type        = list(string)
  default     = ["203.0.113.0/24"]
}

variable "image" {
  description = "Full image reference from the shared ECR, e.g. <account>.dkr.ecr.us-east-1.amazonaws.com/qualvane:<sha>."
  type        = string
}

variable "certificate_validated" {
  type    = bool
  default = false
}

provider "aws" {
  region = var.region
  default_tags {
    tags = { app = "qualvane", tenant = var.customer, managed_by = "terraform" }
  }
}

module "host" {
  source = "../../modules/host"

  name                  = "qualvane-${var.customer}"
  domains               = ["${var.customer}.qualvane.com"]
  image                 = var.image
  vpc_cidr              = "10.41.0.0/16"
  allowed_cidrs         = var.customer_cidrs
  host_ip_allowlist     = var.customer_cidrs
  certificate_validated = var.certificate_validated
  web_count             = 2
  worker_count          = 1
  db_multi_az           = true
  db_instance_class     = "db.t4g.medium"
}

output "load_balancer_dns" { value = module.host.load_balancer_dns }
output "certificate_validation_records" { value = module.host.certificate_validation_records }
output "cluster_name" { value = module.host.cluster_name }
output "app_secret_arn" { value = module.host.app_secret_arn }
